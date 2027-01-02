import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import type { LocalMcpServer } from '@/mcp/server'
import type { SprawlToolService } from '@/mcp/tool-service'
import type { SpawnChildSpec, SpawnChildrenToolResult } from '@/mcp/types'
import type { AgentRunner } from '@/orchestrator/agent-runner'
import {
  applyRuntimeGuardrails,
  type RuntimeGuardrailPatch,
  buildOrchestratorSnapshot,
  completeWinningAgent,
  evaluateSwarmQuiescence,
  markAgentBranchExhausted,
  notifyParentOfAgentFailure,
  pruneBranchManually,
  recordCapReached,
  resolveCapOrExhaustionOutcome,
  terminatePrunedAgentSubtree,
} from '@/orchestrator/controls'
import {
  deliverHumanMessage,
  interruptLeadAgent,
  publishDeliverableCheckpoint,
  stopAllActiveAgents,
} from '@/orchestrator/conversation'
import type { ProposalEvaluator } from '@/orchestrator/evaluator'
import { completeRunFinalization, flushSqliteWal } from '@/orchestrator/finalizer'
import {
  activateFollowUpLeadAndDeliver,
  initializeFollowUpRunRecord,
  reconcilePersistedGuardrails,
} from '@/orchestrator/follow-up'
import type { ProfileHealthTracker } from '@/orchestrator/profile-health'
import * as recovery from '@/orchestrator/recovery'
import type { MessageRouter } from '@/orchestrator/router'
import type { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import {
  createOrchestratorSubsystems,
  dispatchWatchdogStallDecision,
  finalizeHaltedRunState,
  runOrchestratorQuiescencePass,
  runOrchestratorWatchdogTick,
  runQueuedAgentSlot,
  runTrackedAgentExpansion,
  steerActiveRun,
} from '@/orchestrator/subsystems'
import {
  DEFAULT_WATCHDOG_INTERVAL_MS,
  OrchestratorError,
  resolveDriverMap,
  type CapKind,
  type FollowUpOptions,
  type InterruptLeadResult,
  type LeadWaitingHumanReason,
  type OrchestratorEvent,
  type OrchestratorEventListener,
  type OrchestratorOutcome,
  type OrchestratorRunResult,
  type OrchestratorSnapshot,
  type OrchestratorSteerTarget,
  type SendHumanMessageOptions,
  type SendHumanMessageResult,
  type StopAllActiveResult,
  type SwarmOrchestratorOptions,
} from '@/orchestrator/types'
import { SwarmWatchdog, type WatchdogStallDecision } from '@/orchestrator/watchdog'
import {
  LEAD_COORDINATOR_AGENT_ID,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type AgentRecord,
  type Clock,
  type MessageRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'
import type { RepoPromotionStrategy } from '@/workspace/types'

/**
 * Core recursive swarm orchestration engine connecting SQLite WAL store, isolated
 * workspaces, local MCP server, CLI drivers, turn-boundary router, watchdog,
 * direct-to-result proposal finalization, and crash recovery.
 */
export class SwarmOrchestrator {
  private readonly store: SprawlStore
  private readonly workspaceManager: WorkspaceManager
  private readonly drivers: ReadonlyMap<HarnessKind, CliDriver>
  private config: ResolvedRunConfig
  private readonly options: SwarmOrchestratorOptions
  private readonly clock: Clock | undefined
  private readonly nowMs: () => number
  private readonly listeners = new Set<OrchestratorEventListener>()

  private runId: string | null = null
  private started = false
  private finished = false
  private runActive = false
  private bootstrapping = false
  private startedAtMs = 0

  private semaphore!: ConcurrencySemaphore
  private router!: MessageRouter
  private watchdog!: SwarmWatchdog
  private profileHealth!: ProfileHealthTracker
  private evaluator!: ProposalEvaluator
  private runner!: AgentRunner
  private toolService!: SprawlToolService
  private mcpServer: LocalMcpServer | null = null

  private runAbortController = new AbortController()
  private watchdogTimer: ReturnType<typeof setInterval> | null = null

  private readonly scheduledAgents = new Set<string>()
  private readonly pendingWakeAgents = new Set<string>()
  private readonly activeTasks = new Set<Promise<void>>()
  private readonly activeExpansions = new Set<Promise<void>>()
  private readonly expandingAgentIds = new Set<string>()
  private readonly pendingSpawnSourceByParent = new Map<string, 'manual' | 'watchdog'>()
  private readonly handledEventIds = new Set<number>()
  private readonly notifiedAllChildrenDoneParents = new Set<string>()
  private lastProcessedEventId = 0

  private winningProposalId: string | null = null
  private winningPromotionStrategy: RepoPromotionStrategy | undefined
  private winningOutputDir: string | undefined
  private finishOutcome: OrchestratorOutcome | null = null
  private finishStopReason = ''
  private isFollowUpWave = false
  private leadWaitingHumanReason: LeadWaitingHumanReason | null = null
  private deliverableCheckpointCount = 0

  private resolveRunLoop: (() => void) | null = null
  private runPromise: Promise<OrchestratorRunResult> | null = null
  private quiescenceQueued = false
  private readonly reconcileCoalescer = recovery.createSingleFlightCoalescer({
    canRun: () => this.runId !== null && this.runActive && !this.finished,
    runPass: () => this.runReconcileStorePass(),
    onCompletedCleanly: () => this.requestQuiescenceCheck(),
  })

  constructor(options: SwarmOrchestratorOptions) {
    this.options = options
    this.store = options.store
    this.workspaceManager = options.workspaceManager
    this.drivers = resolveDriverMap(options.drivers)
    this.config = options.config
    this.clock = options.clock
    this.nowMs = options.nowMs ?? (() => Date.now())
    if (options.onEvent !== undefined) {
      this.listeners.add(options.onEvent)
    }
  }

  onEvent(listener: OrchestratorEventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getRunId(): string | null {
    return this.runId
  }

  getMcpBaseUrl(): string | null {
    return this.mcpServer?.isListening ? this.mcpServer.baseUrl : null
  }

  getSnapshot(): OrchestratorSnapshot {
    return buildOrchestratorSnapshot({
      runId: this.requireActiveRunId(),
      store: this.store,
      semaphore: this.semaphore,
      startedAtMs: this.startedAtMs,
      nowMs: this.nowMs,
      mcpBaseUrl: this.getMcpBaseUrl(),
      drivers: this.drivers,
      getLiveSession: (id) => this.runner?.getLiveSession(id),
    })
  }

  start(): Promise<OrchestratorRunResult> {
    if (this.started && this.runPromise !== null) {
      throw new OrchestratorError('ALREADY_STARTED', 'SwarmOrchestrator has already been started')
    }
    this.started = true
    this.runPromise = this.executeRunLifecycle()
    return this.runPromise
  }

  followUp(message: string, options: FollowUpOptions = {}): Promise<OrchestratorRunResult> {
    if (this.runActive && !this.finished) {
      throw new OrchestratorError(
        'INVALID_STATE',
        'Cannot start a follow-up while the run is still active; use steer() instead',
      )
    }
    this.started = true
    this.runPromise = this.executeFollowUpLifecycle(message, options)
    return this.runPromise
  }

  isLeadWaitingHuman(): boolean {
    return this.leadWaitingHumanReason !== null
  }

  private isContinuousMode(): boolean {
    return this.options.continuous === true && !this.config.headless
  }

  private setLeadWaitingHuman(
    reason: LeadWaitingHumanReason,
    options?: { readonly onlyIfUnset?: boolean },
  ): void {
    const runId = this.runId
    if (runId === null) {
      return
    }
    if (options?.onlyIfUnset === true && this.leadWaitingHumanReason !== null) {
      return
    }
    this.watchdog.setAwaitingHuman(LEAD_COORDINATOR_AGENT_ID, true)
    if (this.leadWaitingHumanReason === reason) {
      return
    }
    this.leadWaitingHumanReason = reason
    this.emit({
      type: 'lead_waiting_human',
      runId,
      timestamp: nowIso(this.clock),
      agentId: LEAD_COORDINATOR_AGENT_ID,
      reason,
    })
  }

  private clearLeadWaitingHuman(): void {
    if (
      this.leadWaitingHumanReason !== null ||
      this.watchdog.isAwaitingHuman(LEAD_COORDINATOR_AGENT_ID)
    ) {
      this.leadWaitingHumanReason = null
      this.watchdog.setAwaitingHuman(LEAD_COORDINATOR_AGENT_ID, false)
    }
  }

  private requireLiveRunId(errorMessage: string): string {
    const runId = this.requireActiveRunId()
    if (!this.runActive || this.finished) {
      throw new OrchestratorError('INVALID_STATE', errorMessage)
    }
    return runId
  }

  async sendHumanMessage(
    message: string,
    options?: SendHumanMessageOptions,
  ): Promise<SendHumanMessageResult> {
    const runId = this.requireLiveRunId(
      'Cannot send human message because the run is no longer active; call followUp() to start a new wave on a finished run',
    )
    return deliverHumanMessage({
      runId,
      store: this.store,
      router: this.router,
      watchdog: this.watchdog,
      continuousMode: this.isContinuousMode(),
      message,
      ...(options !== undefined ? { options } : {}),
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
      steerAgent: (agentId, prompt) => this.runner.steerAgent(agentId, prompt),
      interruptLead: (reason) => this.interruptLead(reason),
      interruptAgent: (agentId) => this.runner.interruptAgent(agentId),
      clearLeadWaitingHuman: () => this.clearLeadWaitingHuman(),
      wasLeadRecentlyInterrupted: () => this.leadWaitingHumanReason === 'interrupted',
      scheduleWake: (agentId, reason, priority) =>
        this.scheduleAgentWake(agentId, reason, priority),
      scheduleLaunch: (agentId, resumed, priority) =>
        this.scheduleAgentLaunch(agentId, { resumed, priority }),
    })
  }

  async interruptLead(reason = 'Interrupted by user'): Promise<InterruptLeadResult> {
    const runId = this.requireLiveRunId('Cannot interrupt lead: run is no longer active')
    return interruptLeadAgent({
      runId,
      store: this.store,
      semaphore: this.semaphore,
      router: this.router,
      scheduledAgents: this.scheduledAgents,
      pendingWakeAgents: this.pendingWakeAgents,
      reason,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
      interruptAgent: (agentId) => this.runner.interruptAgent(agentId),
      setLeadWaitingHuman: (waitingReason) => this.setLeadWaitingHuman(waitingReason),
    })
  }

  async stopAllActive(reason = 'Stopped by user'): Promise<StopAllActiveResult> {
    const runId = this.requireLiveRunId('Cannot stop active agents: run is no longer active')
    return stopAllActiveAgents({
      runId,
      store: this.store,
      semaphore: this.semaphore,
      router: this.router,
      scheduledAgents: this.scheduledAgents,
      pendingWakeAgents: this.pendingWakeAgents,
      notifiedAllChildrenDoneParents: this.notifiedAllChildrenDoneParents,
      reason,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
      interruptAgent: (agentId) => this.runner.interruptAgent(agentId),
      stopAgent: (agentId) => this.runner.stopAgent(agentId, 'SIGTERM'),
      setLeadWaitingHuman: (waitingReason) => this.setLeadWaitingHuman(waitingReason),
    })
  }

  steer(target: OrchestratorSteerTarget, message: string): Promise<MessageRecord> {
    return Promise.resolve(
      steerActiveRun({
        runId: this.requireActiveRunId(),
        store: this.store,
        router: this.router,
        watchdog: this.watchdog,
        target,
        message,
        leadWaitingHumanReason: this.leadWaitingHumanReason,
        ...(this.clock !== undefined ? { clock: this.clock } : {}),
        emit: (event) => this.emit(event),
        clearLeadWaitingHuman: () => this.clearLeadWaitingHuman(),
        requestQuiescenceCheck: () => this.requestQuiescenceCheck(),
        scheduleWake: (agentId, reason, priority) =>
          this.scheduleAgentWake(agentId, reason, priority),
      }),
    )
  }

  pruneBranch(agentId: string, reason: string): Promise<readonly AgentRecord[]> {
    return pruneBranchManually({
      runId: this.requireActiveRunId(),
      store: this.store,
      router: this.router,
      watchdog: this.watchdog,
      agentId,
      reason,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
      onEventAppended: (eventId) => this.handledEventIds.add(eventId),
      terminateAndCleanup: (ids, pruneReason) =>
        this.terminateAndCleanupPrunedAgents(ids, pruneReason),
      requestQuiescenceCheck: () => this.requestQuiescenceCheck(),
    })
  }

  expandAgent(
    agentId: string,
    customChildren?: readonly SpawnChildSpec[],
    source: 'manual' | 'watchdog' = 'manual',
  ): Promise<SpawnChildrenToolResult> {
    return runTrackedAgentExpansion({
      runId: this.requireActiveRunId(),
      store: this.store,
      workspaceManager: this.workspaceManager,
      drivers: this.drivers,
      config: this.config,
      options: this.options,
      semaphore: this.semaphore,
      scheduledAgents: this.scheduledAgents,
      pendingWakeAgents: this.pendingWakeAgents,
      expandingAgentIds: this.expandingAgentIds,
      activeExpansions: this.activeExpansions,
      pendingSpawnSourceByParent: this.pendingSpawnSourceByParent,
      toolService: this.toolService,
      profileHealth: this.profileHealth,
      signal: this.runAbortController.signal,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      agentId,
      ...(customChildren !== undefined ? { customChildren } : {}),
      source,
      emit: (event) => this.emit(event),
      emitCapReached: (cap, detail) => this.emitCapReached(cap, detail),
      stopRunningAgent: (id) => this.runner.stopAgent(id, 'SIGTERM'),
    })
  }

  updateGuardrails(patch: RuntimeGuardrailPatch): RunRecord {
    const updated = applyRuntimeGuardrails({
      runId: this.requireActiveRunId(),
      store: this.store,
      semaphore: this.semaphore,
      watchdog: this.watchdog,
      patch,
    })
    this.config = reconcilePersistedGuardrails(updated, this.config)
    return updated
  }

  async pause(reason = 'Paused by user'): Promise<void> {
    if (this.finished || this.runId === null) {
      return
    }
    const hasDelivered =
      this.isContinuousMode() &&
      this.deliverableCheckpointCount > 0 &&
      this.winningProposalId !== null
    this.finishOutcome = 'paused'
    this.finishStopReason = reason
    this.runActive = false
    this.runAbortController.abort(reason)
    this.semaphore.cancelAllQueued(reason)
    this.runner.signalStopAll('SIGTERM')
    this.store.resetOrphanedRunningAgents(this.runId, { recordEvent: true })
    if (hasDelivered) {
      this.store.updateRunStatus(this.runId, 'completed')
    }
    this.resolveRunLoop?.()
  }

  async cancel(reason = 'Cancelled by user'): Promise<void> {
    if (this.finished || this.runId === null) {
      return
    }
    this.haltRunExecution({ outcome: 'cancelled', stopReason: reason, runStatus: 'cancelled' })
  }

  private resetWaveRuntimeState(options?: {
    readonly promotionStrategy?: RepoPromotionStrategy
    readonly outputDir?: string
    readonly isFollowUp?: boolean
  }): void {
    this.finished = false
    this.runActive = true
    this.bootstrapping = false
    this.quiescenceQueued = false
    this.reconcileCoalescer.reset()
    this.resolveRunLoop = null
    this.finishOutcome = null
    this.finishStopReason = ''
    this.winningProposalId = null
    this.winningPromotionStrategy = options?.promotionStrategy
    this.winningOutputDir = options?.outputDir
    this.isFollowUpWave = options?.isFollowUp ?? false
    this.leadWaitingHumanReason = null
    this.deliverableCheckpointCount = 0
    this.runAbortController = new AbortController()
    this.scheduledAgents.clear()
    this.pendingWakeAgents.clear()
    this.activeTasks.clear()
    this.activeExpansions.clear()
    this.expandingAgentIds.clear()
    this.pendingSpawnSourceByParent.clear()
    this.handledEventIds.clear()
    this.notifiedAllChildrenDoneParents.clear()
  }

  private async runUntilFinished(
    runId: string,
    bootstrap: () => Promise<void>,
  ): Promise<OrchestratorRunResult> {
    try {
      this.bootstrapping = true
      try {
        await bootstrap()
      } finally {
        this.bootstrapping = false
      }
      this.startWatchdogTimer()
      this.requestQuiescenceCheck()
      if (!this.finished && this.finishOutcome === null) {
        await new Promise<void>((resolve) => {
          this.resolveRunLoop = resolve
        })
      }
      return await this.completeAndTeardown(runId)
    } catch (error) {
      this.runAbortController.abort(error instanceof Error ? error.message : String(error))
      await this.teardownRuntime('fatal_error')
      flushSqliteWal(this.store)
      throw error
    }
  }

  private async bootAndRunWave(params: {
    readonly run: RunRecord
    readonly lastProcessedEventId: number
    readonly resumed: boolean
    readonly followUp?: boolean
    readonly waveOptions?: Parameters<SwarmOrchestrator['resetWaveRuntimeState']>[0]
    readonly bootstrap: () => Promise<void>
  }): Promise<OrchestratorRunResult> {
    this.lastProcessedEventId = params.lastProcessedEventId
    this.runId = params.run.id
    this.resetWaveRuntimeState(params.waveOptions)
    this.initializeSubsystems(params.run)
    await this.mcpServer?.start()
    this.emit({
      type: 'run_started',
      runId: params.run.id,
      timestamp: nowIso(this.clock),
      run: params.run,
      resumed: params.resumed,
      ...(params.followUp === true ? { followUp: true } : {}),
    })
    return this.runUntilFinished(params.run.id, params.bootstrap)
  }

  private async executeRunLifecycle(): Promise<OrchestratorRunResult> {
    this.startedAtMs = this.nowMs()
    await this.workspaceManager.init()
    const isResume = this.options.resume === true
    const initialized = recovery.initializeRunForStart({
      store: this.store,
      workspaceManager: this.workspaceManager,
      config: this.config,
      resume: isResume,
      prompt: this.options.prompt,
      runId: this.options.runId,
    })
    return this.bootAndRunWave({
      run: initialized.run,
      lastProcessedEventId: initialized.lastProcessedEventId,
      resumed: isResume,
      bootstrap: () =>
        recovery.bootstrapOrRecoverRun({
          isResume,
          store: this.store,
          workspaceManager: this.workspaceManager,
          config: this.config,
          run: initialized.run,
          router: this.router,
          evaluator: this.evaluator,
          watchdog: this.watchdog,
          profileHealth: this.profileHealth,
          ...(this.clock !== undefined ? { clock: this.clock } : {}),
          emit: (event) => this.emit(event),
          onUserQuestionPending: () => this.setLeadWaitingHuman('user_question'),
          onEventAppended: (eventId) => this.handledEventIds.add(eventId),
          scheduleLaunch: (agentId, resumed) =>
            this.scheduleAgentLaunch(agentId, { resumed, priority: 0 }),
          scheduleWake: (agentId, reason, priority) =>
            this.scheduleAgentWake(agentId, reason, priority),
        }),
    })
  }

  private async executeFollowUpLifecycle(
    message: string,
    options: FollowUpOptions,
  ): Promise<OrchestratorRunResult> {
    this.startedAtMs = this.nowMs()
    await this.workspaceManager.init()
    const initialized = initializeFollowUpRunRecord({
      store: this.store,
      workspaceManager: this.workspaceManager,
      config: this.config,
      preservePersistedGuardrails: this.runId !== null,
      runId: this.runId ?? this.options.runId,
      message,
      options,
    })
    if (initialized.effectiveConfig !== undefined) {
      this.config = initialized.effectiveConfig
    }
    return this.bootAndRunWave({
      run: initialized.run,
      lastProcessedEventId: initialized.lastProcessedEventId,
      resumed: true,
      followUp: true,
      waveOptions: {
        ...(options.promotionStrategy !== undefined
          ? { promotionStrategy: options.promotionStrategy }
          : {}),
        ...(options.outputDir !== undefined ? { outputDir: options.outputDir } : {}),
        isFollowUp: true,
      },
      bootstrap: async () => {
        await activateFollowUpLeadAndDeliver({
          store: this.store,
          workspaceManager: this.workspaceManager,
          config: this.config,
          initialized,
          router: this.router,
          watchdog: this.watchdog,
          evaluator: this.evaluator,
          profileHealth: this.profileHealth,
          notifiedAllChildrenDoneParents: this.notifiedAllChildrenDoneParents,
          ...(this.clock !== undefined ? { clock: this.clock } : {}),
          emit: (event) => this.emit(event),
          scheduleFollowUpLaunch: (agentId, resumed) =>
            this.enqueueAgentSlot({
              agentId,
              trackingSet: this.scheduledAgents,
              priority: 25,
              resumed,
              isWake: true,
            }),
        })
      },
    })
  }

  private initializeSubsystems(run: RunRecord): void {
    const subsystems = createOrchestratorSubsystems({
      run,
      store: this.store,
      workspaceManager: this.workspaceManager,
      drivers: this.drivers,
      config: this.config,
      options: this.options,
      signal: this.runAbortController.signal,
      startedAtMs: this.startedAtMs,
      nowMs: this.nowMs,
      continuousMode: this.isContinuousMode(),
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
      isRunActive: () => this.runActive && !this.finished,
      isAgentExpanding: (agentId) => this.expandingAgentIds.has(agentId),
      scheduleAgentWake: (agentId, reason, priority) =>
        this.scheduleAgentWake(agentId, reason, priority),
      requestQuiescenceCheck: () => this.requestQuiescenceCheck(),
      triggerImmediateResolution: (params) => this.triggerImmediateResolution(params),
      markStoreEventHandled: (kind, matches) => this.markStoreEventHandled(kind, matches),
      pendingSpawnSourceByParent: this.pendingSpawnSourceByParent,
      notifiedAllChildrenDoneParents: this.notifiedAllChildrenDoneParents,
      scheduleAgentLaunch: (agentId, options) => this.scheduleAgentLaunch(agentId, options),
      terminateAndCleanupPrunedAgents: (agentIds, reason) =>
        this.terminateAndCleanupPrunedAgents(agentIds, reason),
      stopCompletedAgents: (agentIds, reason) => this.stopCompletedAgents(agentIds, reason),
      clearCompletedAgentState: (agentId, reason) => this.clearCompletedAgentState(agentId, reason),
      reconcileOutOfProcessEvents: () => this.reconcileOutOfProcessEvents(),
      checkAndHandleRunCaps: () => this.checkAndHandleRunCaps(),
      handleWatchdogStall: (decision) => this.handleWatchdogStall(decision),
      handleAgentFailed: (agent, detail) => this.handleAgentFailed(agent, detail),
      onTurnStarted: (agentId) => {
        if (agentId === LEAD_COORDINATOR_AGENT_ID && !this.watchdog.hasPendingUserQuestion()) {
          this.clearLeadWaitingHuman()
        }
      },
      onUserQuestionPending: () => this.setLeadWaitingHuman('user_question'),
    })
    this.semaphore = subsystems.semaphore
    this.router = subsystems.router
    this.watchdog = subsystems.watchdog
    this.profileHealth = subsystems.profileHealth
    this.evaluator = subsystems.evaluator
    this.toolService = subsystems.toolService
    this.mcpServer = subsystems.mcpServer
    this.runner = subsystems.runner
  }

  private enqueueAgentSlot(params: {
    readonly agentId: string
    readonly trackingSet: Set<string>
    readonly priority: number
    readonly resumed: boolean
    readonly isWake: boolean
  }): void {
    if (params.agentId === LEAD_COORDINATOR_AGENT_ID) {
      this.clearLeadWaitingHuman()
    }
    params.trackingSet.add(params.agentId)
    this.trackBackgroundTask(
      runQueuedAgentSlot({
        ...params,
        semaphore: this.semaphore,
        signal: this.runAbortController.signal,
        store: this.store,
        runner: this.runner,
        expandingAgentIds: this.expandingAgentIds,
        isRunActive: () => this.runActive && !this.finished,
        onBeforeLeadStart: () => this.clearLeadWaitingHuman(),
        requestQuiescenceCheck: () => this.requestQuiescenceCheck(),
      }),
    )
  }

  private isAgentBusyOrQueued(agentId: string): boolean {
    return (
      this.scheduledAgents.has(agentId) ||
      this.pendingWakeAgents.has(agentId) ||
      this.expandingAgentIds.has(agentId) ||
      this.semaphore.hasActive(agentId) ||
      this.router.isInTurn(agentId)
    )
  }

  private scheduleAgentLaunch(
    agentId: string,
    options: { readonly resumed: boolean; readonly priority: number },
  ): void {
    if (!this.runActive || this.finished || this.isAgentBusyOrQueued(agentId)) {
      return
    }
    this.enqueueAgentSlot({
      agentId,
      trackingSet: this.scheduledAgents,
      priority: options.priority,
      resumed: options.resumed,
      isWake: false,
    })
  }

  private scheduleAgentWake(agentId: string, _reason: string, priority: number): void {
    if (
      !this.runActive ||
      this.finished ||
      this.runId === null ||
      (agentId === LEAD_COORDINATOR_AGENT_ID && this.watchdog.hasPendingUserQuestion())
    ) {
      return
    }
    const agent = this.store.getAgent(agentId)
    if (
      agent === null ||
      agent.status === 'running' ||
      TERMINAL_AGENT_STATUSES.has(agent.status) ||
      this.isAgentBusyOrQueued(agentId)
    ) {
      return
    }
    if (agent.status === 'sleeping') {
      const queued = this.store.transitionAgentStatus(agentId, 'queued')
      this.emit({
        type: 'agent_status_changed',
        runId: this.runId,
        timestamp: nowIso(this.clock),
        agent: queued,
        previousStatus: 'sleeping',
      })
    }
    this.enqueueAgentSlot({
      agentId,
      trackingSet: this.pendingWakeAgents,
      priority,
      resumed: true,
      isWake: true,
    })
  }

  private handleWatchdogStall(decision: WatchdogStallDecision): Promise<void> {
    return dispatchWatchdogStallDecision({
      runId: this.runId,
      store: this.store,
      semaphore: this.semaphore,
      router: this.router,
      watchdog: this.watchdog,
      decision,
      expandingAgentIds: this.expandingAgentIds,
      activeExpansions: this.activeExpansions,
      signal: this.runAbortController.signal,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      isRunActive: () => this.runActive && !this.finished,
      emit: (event) => this.emit(event),
      hasLiveSession: (id) => this.runner.hasLiveSession(id),
      stopAgent: (id) => this.runner.stopAgent(id, 'SIGTERM'),
      scheduleWake: (agentId, reason, priority) =>
        this.scheduleAgentWake(agentId, reason, priority),
      expandAgent: (agentId) => this.expandAgent(agentId, undefined, 'watchdog'),
      markBranchExhausted: (agentId, awaitStop) => this.markBranchExhausted(agentId, awaitStop),
      requestQuiescenceCheck: () => this.requestQuiescenceCheck(),
      trackBackgroundTask: (task) => this.trackBackgroundTask(task),
    })
  }

  private markBranchExhausted(agentId: string, awaitStop = false): Promise<void> {
    return markAgentBranchExhausted({
      runId: this.runId,
      store: this.store,
      semaphore: this.semaphore,
      router: this.router,
      scheduledAgents: this.scheduledAgents,
      pendingWakeAgents: this.pendingWakeAgents,
      agentId,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
      hasLiveSession: (id) => this.runner.hasLiveSession(id),
      stopAgent: (id) => this.runner.stopAgent(id, 'SIGTERM'),
      trackTask: (task) => this.trackBackgroundTask(task),
      awaitStop,
    })
  }

  private handleAgentFailed(agent: AgentRecord, detail: string): Promise<void> {
    notifyParentOfAgentFailure({
      store: this.store,
      router: this.router,
      watchdog: this.watchdog,
      agent,
      detail,
      scheduleWake: (agentId, reason, priority) =>
        this.scheduleAgentWake(agentId, reason, priority),
    })
    this.requestQuiescenceCheck()
    return Promise.resolve()
  }

  private reconcileOutOfProcessEvents(): Promise<void> {
    return this.reconcileCoalescer.run()
  }

  private async runReconcileStorePass(): Promise<void> {
    if (this.runId === null) {
      return
    }
    const nextLastId = await recovery.reconcileStoreEvents({
      runId: this.runId,
      store: this.store,
      workspaceManager: this.workspaceManager,
      router: this.router,
      watchdog: this.watchdog,
      evaluator: this.evaluator,
      handledEventIds: this.handledEventIds,
      lastProcessedEventId: this.lastProcessedEventId,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
      onUserQuestionPending: () => this.setLeadWaitingHuman('user_question'),
      onParentSpawnedChildren: (parentId) => {
        this.notifiedAllChildrenDoneParents.delete(parentId)
      },
      onAgentFailed: (agent, detail) => this.handleAgentFailed(agent, detail),
      onRequestQuiescenceCheck: () => this.requestQuiescenceCheck(),
      scheduleLaunch: (agentId, resumed) =>
        this.scheduleAgentLaunch(agentId, { resumed, priority: 0 }),
      scheduleWake: (agentId, reason, priority) =>
        this.scheduleAgentWake(agentId, reason, priority),
      notifiedAllChildrenDoneParents: this.notifiedAllChildrenDoneParents,
      terminatePruned: (agentIds, reason) => this.terminateAndCleanupPrunedAgents(agentIds, reason),
      stopCompleted: (agentIds, reason) => this.stopCompletedAgents(agentIds, reason),
      onCompletedSelfAgent: (agentId, reason) => this.clearCompletedAgentState(agentId, reason),
    })
    if (nextLastId > this.lastProcessedEventId) {
      this.lastProcessedEventId = nextLastId
    }
  }

  private async checkAndHandleRunCaps(): Promise<boolean> {
    if (!this.runActive || this.finished || this.runId === null) {
      return true
    }
    const violation = this.watchdog.checkRunCaps()
    if (violation === null) {
      return false
    }
    this.emitCapReached(violation.cap, violation.detail)
    await this.finalizeOnCapOrExhaustion(violation.detail)
    return true
  }

  private startWatchdogTimer(): void {
    this.stopWatchdogTimer()
    const intervalMs = Math.max(
      10,
      this.options.watchdog?.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS,
    )
    this.watchdogTimer = setInterval(() => {
      void this.runWatchdogTick()
    }, intervalMs)
    this.watchdogTimer.unref()
  }

  private stopWatchdogTimer(): void {
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = null
    }
  }

  private runWatchdogTick(): Promise<void> {
    return runOrchestratorWatchdogTick({
      isRunActive: () => this.runActive && !this.finished && this.runId !== null,
      store: this.store,
      runner: this.runner,
      watchdog: this.watchdog,
      stopWatchdogTimer: () => this.stopWatchdogTimer(),
      reconcileOutOfProcessEvents: () => this.reconcileOutOfProcessEvents(),
      emitCapReached: (cap, detail) => this.emitCapReached(cap, detail),
      finalizeOnCapOrExhaustion: (reason) => this.finalizeOnCapOrExhaustion(reason),
      handleWatchdogStall: (decision) => this.handleWatchdogStall(decision),
      requestQuiescenceCheck: () => this.requestQuiescenceCheck(),
    })
  }

  private requestQuiescenceCheck(): void {
    if (this.quiescenceQueued || !this.runActive || this.finished) {
      return
    }
    this.quiescenceQueued = true
    queueMicrotask(() => {
      this.quiescenceQueued = false
      void this.checkQuiescence().catch(() => {
        // Transient store errors during quiescence checks back off to the watchdog timer.
      })
    })
  }

  private checkQuiescence(): Promise<void> {
    return runOrchestratorQuiescencePass({
      runId: this.runId,
      isRunActive: () => this.runActive && !this.finished,
      store: this.store,
      isBusy: () =>
        this.bootstrapping ||
        this.reconcileCoalescer.isInFlight ||
        this.semaphore.activeCount > 0 ||
        this.semaphore.queuedCount > 0 ||
        this.scheduledAgents.size > 0 ||
        this.pendingWakeAgents.size > 0 ||
        this.evaluator.inFlightCount > 0 ||
        this.activeExpansions.size > 0,
      lastProcessedEventId: this.lastProcessedEventId,
      handledEventIds: this.handledEventIds,
      reconcileOutOfProcessEvents: () => this.reconcileOutOfProcessEvents(),
      evaluateQuiescence: (runId) =>
        evaluateSwarmQuiescence({
          runId,
          store: this.store,
          router: this.router,
          watchdog: this.watchdog,
          notifiedAllChildrenDoneParents: this.notifiedAllChildrenDoneParents,
          scheduleLaunch: (agentId, resumed) =>
            this.scheduleAgentLaunch(agentId, { resumed, priority: 0 }),
          scheduleWake: (agentId, reason, priority) =>
            this.scheduleAgentWake(agentId, reason, priority),
          handleWatchdogStall: (decision) => this.handleWatchdogStall(decision),
          markBranchExhausted: (agentId) => {
            void this.markBranchExhausted(agentId)
          },
          requestQuiescenceCheck: () => this.requestQuiescenceCheck(),
          finalizeOnExhaustion: (reason) => this.finalizeOnCapOrExhaustion(reason),
          continuousMode: this.isContinuousMode(),
          onLeadAwaitingHuman: (reason) =>
            this.setLeadWaitingHuman(reason ?? 'conversational_reply', {
              onlyIfUnset: reason === undefined,
            }),
        }),
    })
  }

  private async triggerImmediateResolution(params: {
    readonly proposalId: string
    readonly outcome: 'solved' | 'accepted'
    readonly stopReason: string
    readonly promotionStrategy?: RepoPromotionStrategy
    readonly outputDir?: string
  }): Promise<void> {
    if (this.finished || this.finishOutcome !== null || this.runId === null) {
      return
    }
    const winningProposal = this.store.getProposal(params.proposalId)
    const winnerAgentId = winningProposal?.agentId ?? null

    if (this.isContinuousMode() && winningProposal !== null && winnerAgentId !== null) {
      const run = this.store.getRun(this.runId)
      const winnerAgent = this.store.getAgent(winnerAgentId)
      if (run !== null && winnerAgent !== null) {
        const nextCheckpointNumber = this.deliverableCheckpointCount + 1
        const outputDir =
          params.outputDir ?? this.winningOutputDir ?? this.options.outputDir ?? this.config.output
        const promotionStrategy =
          params.promotionStrategy ??
          this.winningPromotionStrategy ??
          this.options.promotionStrategy ??
          'branch'
        const checkpointResult = await publishDeliverableCheckpoint({
          runId: run.id,
          store: this.store,
          workspaceManager: this.workspaceManager,
          router: this.router,
          watchdog: this.watchdog,
          run,
          proposal: winningProposal,
          agent: winnerAgent,
          checkpointNumber: nextCheckpointNumber,
          promotionStrategy,
          ...(outputDir !== undefined ? { outputDir } : {}),
          overwritePromotion:
            nextCheckpointNumber > 1 || this.isFollowUpWave || this.options.resume === true,
          startedAtMs: this.startedAtMs,
          nowMs: this.nowMs,
          ...(this.clock !== undefined ? { clock: this.clock } : {}),
          emit: (event) => this.emit(event),
          scheduleWake: (agentId, reason, priority) =>
            this.scheduleAgentWake(agentId, reason, priority),
          setLeadWaitingHuman: (reason) => this.setLeadWaitingHuman(reason),
        })
        if (checkpointResult.ok) {
          this.deliverableCheckpointCount = nextCheckpointNumber
          this.winningProposalId = params.proposalId
          if (params.promotionStrategy !== undefined) {
            this.winningPromotionStrategy = params.promotionStrategy
          }
          if (params.outputDir !== undefined) {
            this.winningOutputDir = params.outputDir
          }
        }
        return
      }
    }

    this.winningProposalId = params.proposalId
    if (params.promotionStrategy !== undefined) {
      this.winningPromotionStrategy = params.promotionStrategy
    }
    if (params.outputDir !== undefined) {
      this.winningOutputDir = params.outputDir
    }

    completeWinningAgent({
      runId: this.runId,
      store: this.store,
      winnerAgentId,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
    })

    this.store.setRunWinnerProposal(this.runId, params.proposalId)
    this.haltRunExecution({
      outcome: params.outcome,
      stopReason: params.stopReason,
      runStatus: 'completed',
      excludeAgentId: winnerAgentId,
    })
  }

  private async finalizeOnCapOrExhaustion(reason: string): Promise<void> {
    if (this.finished || this.finishOutcome !== null || this.runId === null) {
      return
    }
    const run = this.store.getRun(this.runId)
    if (run === null) {
      return
    }
    const outcome = resolveCapOrExhaustionOutcome(this.store, run, reason)
    this.haltRunExecution({ outcome, stopReason: reason, runStatus: 'failed' })
  }

  private haltRunExecution(params: {
    readonly outcome: OrchestratorOutcome
    readonly stopReason: string
    readonly runStatus: RunRecord['status']
    readonly excludeAgentId?: string | null
  }): void {
    if (this.runId === null) {
      return
    }
    this.finishOutcome = params.outcome
    this.finishStopReason = params.stopReason
    this.runActive = false
    this.runAbortController.abort(params.stopReason)
    this.semaphore.cancelAllQueued(params.stopReason)
    this.runner.signalStopAll('SIGTERM')
    this.clearLeadWaitingHuman()
    finalizeHaltedRunState({
      runId: this.runId,
      store: this.store,
      watchdog: this.watchdog,
      runStatus: params.runStatus,
      ...(params.excludeAgentId !== undefined ? { excludeAgentId: params.excludeAgentId } : {}),
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
    })
    this.resolveRunLoop?.()
  }

  private async teardownRuntime(reason: string): Promise<void> {
    this.finished = true
    this.runActive = false
    this.stopWatchdogTimer()
    this.semaphore.cancelAllQueued(reason)
    await this.runner.stopAll('SIGTERM').catch(() => {})
    await this.evaluator.waitForAll().catch(() => {})
    await Promise.allSettled([
      ...this.activeTasks,
      ...this.activeExpansions,
      this.reconcileCoalescer.waitForIdle(),
    ])
    await this.mcpServer?.close().catch(() => {})
  }

  private async completeAndTeardown(runId: string): Promise<OrchestratorRunResult> {
    await this.teardownRuntime('shutdown')

    const outputDir = this.winningOutputDir ?? this.options.outputDir ?? this.config.output
    return completeRunFinalization({
      runId,
      store: this.store,
      workspaceManager: this.workspaceManager,
      outcome: this.finishOutcome ?? 'unsolved',
      stopReason: this.finishStopReason || 'Run finished',
      winningProposalId: this.winningProposalId,
      promotionStrategy:
        this.winningPromotionStrategy ?? this.options.promotionStrategy ?? 'branch',
      ...(outputDir !== undefined ? { outputDir } : {}),
      ...(this.isFollowUpWave ? { overwritePromotion: true } : {}),
      startedAtMs: this.startedAtMs,
      nowMs: this.nowMs,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
    })
  }

  private terminateAndCleanupPrunedAgents(
    agentIds: readonly string[],
    reason: string,
  ): Promise<void> {
    return terminatePrunedAgentSubtree({
      runId: this.runId,
      store: this.store,
      workspaceManager: this.workspaceManager,
      semaphore: this.semaphore,
      router: this.router,
      scheduledAgents: this.scheduledAgents,
      pendingWakeAgents: this.pendingWakeAgents,
      winningProposalId: this.winningProposalId,
      agentIds,
      reason,
      stopAgent: (id) => this.runner.stopAgent(id, 'SIGTERM'),
    })
  }

  private clearCompletedAgentState(
    agentId: string,
    reason: string,
    options: { readonly scheduleTeardown?: boolean } = {},
  ): void {
    this.semaphore.cancelQueued(agentId, reason)
    this.scheduledAgents.delete(agentId)
    this.pendingWakeAgents.delete(agentId)
    this.router.clearAgent(agentId)
    if (options.scheduleTeardown !== false) {
      this.runner.scheduleCompletedSessionTeardown(agentId)
    }
  }

  private async stopCompletedAgents(agentIds: readonly string[], reason: string): Promise<void> {
    for (const id of agentIds) {
      this.clearCompletedAgentState(id, reason, { scheduleTeardown: false })
    }
    // Intentionally preserve workspaces and #findings for synthesis (unlike prune_branch).
    await Promise.allSettled(agentIds.map((id) => this.runner.stopAgent(id, 'SIGTERM')))
  }

  private markStoreEventHandled(
    kind: string,
    matches: (payload: Readonly<Record<string, unknown>>) => boolean,
  ): void {
    recovery.markStoreEventHandled({
      store: this.store,
      runId: this.runId,
      lastProcessedEventId: this.lastProcessedEventId,
      handledEventIds: this.handledEventIds,
      kind,
      matches,
    })
  }

  private requireActiveRunId(): string {
    if (this.runId === null) {
      throw new OrchestratorError('INVALID_STATE', 'SwarmOrchestrator has not been started yet')
    }
    return this.runId
  }

  private emitCapReached(cap: CapKind, detail: string): void {
    recordCapReached({
      runId: this.runId,
      store: this.store,
      cap,
      detail,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
    })
  }

  private emit(event: OrchestratorEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Isolate listener exceptions from orchestration.
      }
    }
  }

  private trackBackgroundTask(task: Promise<void>): void {
    this.activeTasks.add(task)
    void task
      .catch(() => {})
      .finally(() => {
        this.activeTasks.delete(task)
      })
  }
}

export function createSwarmOrchestrator(options: SwarmOrchestratorOptions): SwarmOrchestrator {
  return new SwarmOrchestrator(options)
}
