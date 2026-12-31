import type { Terminal } from '@earendil-works/pi-tui'
import { summarizeErrorMessage } from '@/adapters/error-summary'
import {
  normalizeToolCallStreamPayload,
  normalizeToolResultStreamPayload,
} from '@/adapters/tool-summary'
import {
  formatPromotionTarget,
  formatScoreDelta,
  resolveRunVerifyMode,
} from '@/cli/headless-bridge'
import {
  buildScoreTrajectoryFromStore,
  collectBestScoreByAgent,
  formatElapsedLabel,
  formatRelativeAge,
  projectStoreChannels,
} from '@/cli/tui-projection'
import {
  formatDurationMs,
  saveGlobalTheme,
  saveScopedRunConfig,
  type ConfigFile,
  type ResolvedRunConfig,
} from '@/config/index'
import type {
  HumanGateState,
  OrchestratorEvent,
  OrchestratorRunResult,
  SwarmOrchestrator,
} from '@/orchestrator/index'
import {
  isLeadCoordinatorAgent,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type SprawlStore,
} from '@/store/index'
import {
  ExposureRecordTui,
  type AgentNodeView,
  type CompletionSummaryView,
  type ExposureAppearance,
  type ExposureState,
  type ExposureThemeOptions,
  type HumanGateProposalView,
  type LiveSettingsState,
  type PromotionMode,
  type ScorePointView,
  type StreamEntryView,
  type UrgencyBannerView,
} from '@/tui/index'
import type { RepoPromotionStrategy } from '@/workspace/index'

export { formatElapsedLabel, formatRelativeAge }

export function readPersistedOptionalCap(
  persisted: Readonly<Record<string, unknown>>,
  key: string,
  fallback: number | undefined,
): number | undefined {
  if (Object.hasOwn(persisted, key) && persisted[key] === null) {
    return undefined
  }
  const value = persisted[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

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
    | 'getPendingHumanGate'
    | 'steer'
    | 'pruneBranch'
    | 'expandAgent'
    | 'acceptHumanGate'
    | 'steerHumanGate'
    | 'expandHumanGate'
    | 'acceptCurrentBest'
    | 'pause'
    | 'cancel'
  > &
    Partial<Pick<SwarmOrchestrator, 'updateGuardrails'>>
  readonly initialRunId: string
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

function formatClockTime(isoTimestamp: string): string {
  const match = /T(\d{2}:\d{2}:\d{2})/.exec(isoTimestamp)
  return match?.[1] ?? isoTimestamp.slice(0, 8)
}

function mapPromotionModeToStrategy(mode: PromotionMode): RepoPromotionStrategy {
  return mode === 'patch' ? 'patch' : 'branch'
}

function mapHumanGateView(
  gate: HumanGateState | null,
  stopDelta: string | undefined,
  workers: readonly AgentRecord[],
): HumanGateProposalView | null {
  if (gate === null) {
    return null
  }
  const activeOtherAgentCount = workers.filter(
    (worker) => worker.id !== gate.agent.id && !TERMINAL_AGENT_STATUSES.has(worker.status),
  ).length
  const activeSiblingCount = workers.filter(
    (worker) =>
      worker.id !== gate.agent.id &&
      worker.parentId === gate.agent.parentId &&
      !TERMINAL_AGENT_STATUSES.has(worker.status),
  ).length
  return {
    proposalId: gate.proposal.id,
    agentId: gate.agent.id,
    harness: gate.agent.harness,
    summary: gate.proposal.summary,
    depth: gate.agent.depth,
    isRootSynthesis: isLeadCoordinatorAgent(gate.agent),
    activeSiblingCount,
    activeOtherAgentCount,
    ...(stopDelta !== undefined ? { deltaLabel: stopDelta } : {}),
    criticVerdict: gate.proposal.criticVerdict ?? 'approved',
    criticNotes:
      gate.proposal.criticFeedback ??
      gate.criticResult?.feedback ??
      'Approved by Adversarial Critic.',
    ...(gate.diffStats !== null
      ? {
          diffStats: {
            filesChanged: gate.diffStats.filesChanged,
            insertions: gate.diffStats.insertions,
            deletions: gate.diffStats.deletions,
            files: gate.diffStats.changedFiles,
          },
        }
      : {}),
    ...(gate.proposal.artifacts.length > 0 ? { artifacts: gate.proposal.artifacts } : {}),
    ...(gate.keyFindings.length > 0
      ? { keyFindings: gate.keyFindings.map((msg) => `${msg.senderLabel}: ${msg.body}`) }
      : {}),
  }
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
  private readonly stalledAgents = new Map<string, StalledAgentInfo>()
  private readonly agentErrors = new Map<string, string>()
  private scoreTrajectory: ScorePointView[] = []
  private completion: CompletionSummaryView | null = null
  private capsReached = false
  private guardrailMaxTimeOverride: number | null | undefined = undefined
  private guardrailMaxCostOverride: number | null | undefined = undefined
  private streamSeq = 0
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
      deferShutdownSummary: true,
      ...(options.terminal !== undefined ? { terminal: options.terminal } : {}),
      ...(effectiveThemeOptions !== undefined ? { themeOptions: effectiveThemeOptions } : {}),
      ...(options.initialDetectedAppearance !== undefined
        ? { initialDetectedAppearance: options.initialDetectedAppearance }
        : {}),
      ...(options.writeOutput !== undefined ? { writeOutput: options.writeOutput } : {}),
      ...(options.logDirectory !== undefined ? { logDirectory: options.logDirectory } : {}),
      actions: {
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
            await this.orchestrator.pruneBranch(agentId, 'Pruned by user from Exposure Record TUI')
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
        onAcceptGate: async (proposalId, promotionMode) => {
          try {
            await this.orchestrator.acceptHumanGate(proposalId, {
              strategy: mapPromotionModeToStrategy(promotionMode),
            })
            this.sync()
          } catch (error) {
            this.reportActionError('acceptGate', error)
          }
        },
        onSteerGate: async (proposalId, feedback) => {
          try {
            await this.orchestrator.steerHumanGate(proposalId, feedback)
            this.sync()
          } catch (error) {
            this.reportActionError('steerGate', error)
          }
        },
        onExpandGate: async (proposalId) => {
          try {
            await this.orchestrator.expandHumanGate(proposalId)
            this.sync()
          } catch (error) {
            this.reportActionError('expandGate', error)
          }
        },
        onAcceptBest: async () => {
          try {
            await this.orchestrator.acceptCurrentBest()
            this.sync()
          } catch (error) {
            this.reportActionError('acceptBest', error)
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
                  leadFraming: this.config.leadFraming,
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
              const run = this.store.isOpen ? this.store.getRun(this.runId) : null
              const hasVerifiedNumericBest =
                run !== null &&
                run.verifyMode === 'numeric' &&
                this.store.getBestVerifiedProposal(run.id, run.verifyDirection ?? 'max') !== null
              if (hasVerifiedNumericBest) {
                await this.orchestrator.cancel('Stopped by user from Exposure Record TUI')
              } else {
                await this.orchestrator.pause('Paused by user from Exposure Record TUI')
              }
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
    const promotionTarget = formatPromotionTarget(result.promotion)
    const outcome: CompletionSummaryView['outcome'] =
      result.outcome === 'solved' ||
      result.outcome === 'accepted' ||
      result.outcome === 'best_of_sprawl'
        ? 'completed'
        : result.outcome === 'paused'
          ? 'paused'
          : result.outcome === 'cancelled'
            ? 'cancelled'
            : 'failed'

    const diffStats =
      result.promotion?.mode === 'repo'
        ? {
            filesChanged: result.promotion.diffStats.filesChanged,
            insertions: result.promotion.diffStats.insertions,
            deletions: result.promotion.diffStats.deletions,
            files: result.promotion.diffStats.changedFiles,
          }
        : undefined

    return {
      outcome,
      ...(result.winnerAgent !== null
        ? {
            winnerAgentId: result.winnerAgent.id,
            winnerHarness: result.winnerAgent.harness,
            winnerProfile: result.winnerAgent.profileName,
            winnerHypothesis: result.winnerAgent.hypothesis,
          }
        : {}),
      ...(result.winnerProposal !== null
        ? {
            winnerProposalId: result.winnerProposal.id,
            winnerSummary: result.winnerProposal.summary,
            ...(result.winnerProposal.criticVerdict !== null
              ? { criticVerdict: result.winnerProposal.criticVerdict }
              : {}),
            ...(result.winnerProposal.criticFeedback !== null
              ? { criticFeedback: result.winnerProposal.criticFeedback }
              : {}),
            ...(result.winnerProposal.verifierScore !== null
              ? { verifierScore: result.winnerProposal.verifierScore }
              : {}),
            ...(result.winnerProposal.artifacts.length > 0
              ? { artifacts: result.winnerProposal.artifacts }
              : {}),
          }
        : {}),
      ...(result.run.verifyDirection !== null
        ? { verifierDirection: result.run.verifyDirection }
        : {}),
      ...(diffStats !== undefined ? { diffStats } : {}),
      ...(promotionTarget !== undefined ? { promotionTarget } : {}),
      ...(result.reportPath !== null ? { reportPath: result.reportPath } : {}),
      resumeCommand: `sprawl resume ${result.run.id}`,
      message: result.stopReason,
    }
  }

  enterPostCompletion(result: OrchestratorRunResult): void {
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
    this.capsReached = false
    this.stalledAgents.clear()
    this.sync()
  }

  start(): () => void {
    this.detach()
    this.detachOrchestrator = this.orchestrator.onEvent((event) => {
      this.handleEvent(event)
    })
    this.app.start()

    if (this.tickIntervalMs > 0) {
      this.tickTimer = setInterval(() => {
        if (this.store.isOpen) {
          this.sync()
        }
      }, this.tickIntervalMs)
      this.tickTimer.unref()
    }

    return () => {
      this.detach()
    }
  }

  detach(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    this.detachOrchestrator?.()
    this.detachOrchestrator = null
  }

  handleEvent(event: OrchestratorEvent): void {
    this.runId = event.runId

    switch (event.type) {
      case 'run_started':
        if (this.store.isOpen) {
          this.scoreTrajectory = buildScoreTrajectoryFromStore(
            event.run,
            this.store.listProposals(event.runId),
          )
        }
        break

      case 'agent_output': {
        const timestamp = formatClockTime(event.timestamp)
        if (event.kind === 'text') {
          this.pushAssistantTextChunk(event.agentId, timestamp, event.text, event.turnNumber)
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
          this.pushStreamEntry({
            agentId: event.agentId,
            timestamp,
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
          this.pushStreamEntry({
            agentId: event.agentId,
            timestamp,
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
          kind: 'system',
          eventKind: 'system',
          text: event.text,
          ...(event.turnNumber !== undefined ? { turnNumber: event.turnNumber } : {}),
        })
        break
      }

      case 'agent_turn_completed':
        this.pushStreamEntry({
          agentId: event.agentId,
          timestamp: formatClockTime(event.timestamp),
          kind: 'system',
          eventKind: 'system',
          text: `Turn ${String(event.turnCount)} completed`,
          turnNumber: event.turnCount,
        })
        break

      case 'agent_status_changed':
        if (event.agent.status === 'running' || TERMINAL_AGENT_STATUSES.has(event.agent.status)) {
          this.stalledAgents.delete(event.agent.id)
        }
        break

      case 'branch_pruned':
        for (const id of event.prunedAgentIds) {
          this.stalledAgents.delete(id)
        }
        break

      case 'branch_completed': {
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
          text: `Completed track (${completedLabel})${summarySuffix}`,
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
        if (event.mode === 'critic' && event.criticResult !== undefined) {
          const verdict = event.criticResult.verdict.toUpperCase()
          const note = (event.criticResult.feedback ?? '').trim()
          const detail = note.length > 0 ? ` — ${note}` : ''
          this.pushStreamEntry({
            agentId: event.proposal.agentId,
            timestamp: formatClockTime(event.timestamp),
            kind: 'system',
            eventKind: 'system',
            text: `Critic ${verdict}${detail}`,
          })
        }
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

      case 'score_improved': {
        const deltaLabel = formatScoreDelta(event.score, event.previousBestScore, event.direction)
        this.scoreTrajectory = [
          ...this.scoreTrajectory,
          {
            label: `w${String(this.scoreTrajectory.length)}`,
            score: event.score,
            deltaLabel,
            agentId: event.proposal.agentId,
          },
        ]
        this.stalledAgents.delete(event.proposal.agentId)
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
    this.detach()
    this.completion = this.buildCompletionSummary(result)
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
        verifyMode: 'open-ended',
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
    let pendingGateState: HumanGateState | null = null
    let elapsedMs = now - Date.parse(run.createdAt)
    if (Number.isNaN(elapsedMs) || elapsedMs < 0) {
      elapsedMs = now - this.startedAtMs
    }

    try {
      const snapshot = this.orchestrator.getSnapshot()
      activeSlots = snapshot.activeSlots
      pendingGateState = snapshot.pendingHumanGate
      elapsedMs = snapshot.elapsedMs
    } catch {
      // Orchestrator may not have initialized its snapshot yet during booting.
      pendingGateState = this.orchestrator.getPendingHumanGate()
    }

    const workers = this.store.listAgents(run.id, { role: 'worker' })
    const proposals = this.store.listProposals(run.id)
    const channels = this.store.getChannelsByRun(run.id)
    const channelNameById = new Map<string, string>(
      channels.map((channel) => [channel.id, channel.name]),
    )
    const workerById = new Map<string, AgentRecord>(workers.map((agent) => [agent.id, agent]))

    const direction = run.verifyDirection ?? 'max'
    const bestScoreByAgent = collectBestScoreByAgent(proposals, direction)

    const winnerProposal =
      run.winnerProposalId !== null ? this.store.getProposal(run.winnerProposalId) : null
    const leadingAgentId =
      winnerProposal?.agentId ??
      pendingGateState?.agent.id ??
      this.scoreTrajectory[this.scoreTrajectory.length - 1]?.agentId ??
      null

    const baselineScore = this.scoreTrajectory[0]?.score ?? null
    const latestPoint = this.scoreTrajectory[this.scoreTrajectory.length - 1]
    const stopDelta =
      latestPoint !== undefined
        ? this.scoreTrajectory.length > 1 && baselineScore !== null
          ? formatScoreDelta(latestPoint.score, baselineScore, direction)
          : (latestPoint.deltaLabel ?? String(latestPoint.score))
        : undefined

    for (const stalledId of this.stalledAgents.keys()) {
      const worker = workerById.get(stalledId)
      if (worker !== undefined && TERMINAL_AGENT_STATUSES.has(worker.status)) {
        this.stalledAgents.delete(stalledId)
      }
    }

    let currentDepth = 0
    const agentViews: AgentNodeView[] = workers.map((agent) => {
      if (agent.depth > currentDepth) {
        currentDepth = agent.depth
      }
      const stallInfo = TERMINAL_AGENT_STATUSES.has(agent.status)
        ? undefined
        : this.stalledAgents.get(agent.id)
      const score = bestScoreByAgent.get(agent.id)
      const deltaLabel =
        score !== undefined
          ? baselineScore !== null && score !== baselineScore
            ? formatScoreDelta(score, baselineScore, direction)
            : String(score)
          : undefined
      const errorReason = this.agentErrors.get(agent.id)
      const scopedChannelName =
        agent.scopedChannelId !== null ? channelNameById.get(agent.scopedChannelId) : undefined

      return {
        id: agent.id,
        parentId: agent.parentId,
        depth: agent.depth,
        hypothesis: agent.hypothesis,
        angle: agent.angle,
        harness: agent.harness,
        profileName: agent.profileName,
        status: agent.status,
        isLeading: leadingAgentId === agent.id,
        ...(stallInfo !== undefined ? { isStalled: true } : {}),
        ...(stallInfo !== undefined && stallInfo.spawnCount > 0
          ? { stallSpawnCount: stallInfo.spawnCount }
          : {}),
        ...(score !== undefined ? { score } : {}),
        ...(deltaLabel !== undefined ? { deltaLabel } : {}),
        ageLabel: formatRelativeAge(agent.lastActivityAt, now),
        ...(errorReason !== undefined ? { errorReason } : {}),
        ...(agent.scopedChannelId !== null ? { scopedChannelId: agent.scopedChannelId } : {}),
        ...(scopedChannelName !== undefined ? { scopedChannelName } : {}),
      }
    })

    const { channelMessages, findings, deadEnds } = projectStoreChannels({
      store: this.store,
      runId: run.id,
      channels,
      workerById,
      leadingAgentId,
      nowMs: now,
    })

    const pendingGate = mapHumanGateView(pendingGateState, stopDelta, workers)
    let urgency: UrgencyBannerView | null = null
    if (pendingGate !== null) {
      urgency = {
        kind: 'human_gate',
        agentId: pendingGate.agentId,
        summary: pendingGate.summary,
        actionsHint: '[a] Accept · [s] Steer · [e] Expand',
      }
    } else {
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
    }

    const totalWorkers = workers.length
    const status = totalWorkers === 0 && run.status === 'running' ? 'booting' : run.status

    const hasPersistedConfig = Object.keys(run.config).length > 0
    const persistedMaxTime =
      this.guardrailMaxTimeOverride !== undefined
        ? (this.guardrailMaxTimeOverride ?? undefined)
        : readPersistedOptionalCap(
            run.config,
            'maxTimeMs',
            hasPersistedConfig ? undefined : this.config?.maxTimeMs,
          )
    const persistedMaxCost =
      this.guardrailMaxCostOverride !== undefined
        ? (this.guardrailMaxCostOverride ?? undefined)
        : readPersistedOptionalCap(
            run.config,
            'maxCost',
            hasPersistedConfig ? undefined : this.config?.maxCost,
          )
    const persistedSandbox =
      typeof run.config['sandbox'] === 'boolean'
        ? run.config['sandbox']
        : (this.config?.sandbox ?? false)
    const activePoolNames =
      this.config !== undefined
        ? this.config.pool.profiles.map((profile) => profile.name)
        : Array.isArray(run.config['pool'])
          ? (run.config['pool'] as unknown[]).filter(
              (entry): entry is string => typeof entry === 'string',
            )
          : []
    const criticProfileName = this.config?.pool.criticProfile?.name

    const settings: LiveSettingsState = {
      workspaceMode: run.workspaceMode,
      sandbox: persistedSandbox,
      ...(run.verifyCmd !== null ? { verifyCmd: run.verifyCmd } : {}),
      ...(run.verifyDirection !== null ? { verifyDirection: run.verifyDirection } : {}),
      ...(run.targetScore !== null ? { targetScore: run.targetScore } : {}),
      ...(persistedMaxTime !== undefined ? { maxTimeMs: persistedMaxTime } : {}),
      ...(persistedMaxCost !== undefined ? { maxCost: persistedMaxCost } : {}),
      activePoolNames,
      ...(criticProfileName !== undefined ? { criticProfileName } : {}),
      defaultSaveScope: 'project',
      theme: this.app?.getThemePreference() ?? this.config?.theme ?? 'auto',
    }

    return {
      runId: run.id,
      mode: run.mode,
      status,
      verifyMode: resolveRunVerifyMode(run),
      branchFactor: run.branchFactor,
      activeSlots,
      maxConcurrent: run.maxConcurrent,
      totalNodes: totalWorkers,
      maxAgents: run.maxAgents,
      currentDepth,
      maxDepth: run.maxDepth,
      ...(stopDelta !== undefined ? { stopDelta } : {}),
      elapsedLabel: formatElapsedLabel(elapsedMs),
      capsReached: this.capsReached || totalWorkers >= run.maxAgents,
      agents: agentViews,
      channelMessages,
      findings,
      deadEnds,
      streamEntries: [...this.streamEntries],
      ...(this.scoreTrajectory.length > 0 ? { scoreTrajectory: [...this.scoreTrajectory] } : {}),
      urgency,
      pendingGate,
      completion: this.completion,
      settings,
      ...(this.canReturnToLauncher ? { canReturnToLauncher: true } : {}),
    }
  }

  private pushAssistantTextChunk(
    agentId: string,
    timestamp: string,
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
