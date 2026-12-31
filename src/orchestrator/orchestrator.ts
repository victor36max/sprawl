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
  cancelRemainingNonTerminalAgents,
  completeWinningAgent,
  evaluateSwarmQuiescence,
  expandBranch,
  markAgentBranchExhausted,
  notifyParentOfAgentFailure,
  notifyParentOfChildStall,
  pruneBranchManually,
  recordCapReached,
  recordWatchdogStallDetected,
  resolveBestVerifiedProposal,
  resolveCapOrExhaustionOutcome,
  resolveCurrentBestProposalForAccept,
  steerRun,
  terminatePrunedAgentSubtree,
} from '@/orchestrator/controls'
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
import { type ConcurrencySemaphore, SemaphoreCancelledError } from '@/orchestrator/semaphore'
import { createOrchestratorSubsystems } from '@/orchestrator/subsystems'
import {
  DEFAULT_WATCHDOG_INTERVAL_MS,
  OrchestratorError,
  resolveDriverMap,
  type CapKind,
  type FollowUpOptions,
  type HumanGateState,
  type OrchestratorEvent,
  type OrchestratorEventListener,
  type OrchestratorOutcome,
  type OrchestratorRunResult,
  type OrchestratorSnapshot,
  type OrchestratorSteerTarget,
  type SwarmOrchestratorOptions,
} from '@/orchestrator/types'
import { SwarmWatchdog, type WatchdogStallDecision } from '@/orchestrator/watchdog'
import {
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
 * verification/Critic pipelines, Human Gate, and crash recovery.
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
  private readonly pendingSpawnSourceByParent = new Map<
    string,
    'manual' | 'watchdog' | 'human_gate'
  >()
  private readonly handledEventIds = new Set<number>()
  private readonly notifiedAllChildrenDoneParents = new Set<string>()
  private lastProcessedEventId = 0

  private winningProposalId: string | null = null
  private winningPromotionStrategy: RepoPromotionStrategy | undefined
  private winningOutputDir: string | undefined
  private finishOutcome: OrchestratorOutcome | null = null
  private finishStopReason = ''
  private isFollowUpWave = false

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

  getPendingHumanGate(): HumanGateState | null {
    return this.evaluator?.getPendingHumanGate() ?? null
  }

  getSnapshot(): OrchestratorSnapshot {
    return buildOrchestratorSnapshot({
      runId: this.requireActiveRunId(),
      store: this.store,
      semaphore: this.semaphore,
      startedAtMs: this.startedAtMs,
      nowMs: this.nowMs,
      pendingHumanGate: this.getPendingHumanGate(),
      mcpBaseUrl: this.getMcpBaseUrl(),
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

  steer(target: OrchestratorSteerTarget, message: string): Promise<MessageRecord> {
    return Promise.resolve(
      steerRun({
        runId: this.requireActiveRunId(),
        store: this.store,
        router: this.router,
        watchdog: this.watchdog,
        target,
        message,
        ...(this.clock !== undefined ? { clock: this.clock } : {}),
        emit: (event) => this.emit(event),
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
    source: 'manual' | 'watchdog' | 'human_gate' = 'manual',
  ): Promise<SpawnChildrenToolResult> {
    const runId = this.requireActiveRunId()
    const addedExpanding = !this.expandingAgentIds.has(agentId)
    if (addedExpanding) {
      this.expandingAgentIds.add(agentId)
    }
    const promise = expandBranch({
      runId,
      store: this.store,
      workspaceManager: this.workspaceManager,
      drivers: this.drivers,
      config: this.config,
      semaphore: this.semaphore,
      scheduledAgents: this.scheduledAgents,
      pendingWakeAgents: this.pendingWakeAgents,
      toolService: this.toolService,
      agentId,
      ...(customChildren !== undefined ? { customChildren } : {}),
      source,
      ...(this.options.synthesizeChildren !== undefined
        ? { customSynthesizer: this.options.synthesizeChildren }
        : {}),
      ...(this.options.watchdog?.synthesizerTimeoutMs !== undefined
        ? { synthesizerTimeoutMs: this.options.watchdog.synthesizerTimeoutMs }
        : {}),
      profileHealth: this.profileHealth,
      signal: this.runAbortController.signal,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
      emitCapReached: (cap, detail) => this.emitCapReached(cap, detail),
      stopRunningAgent: (id) => this.runner.stopAgent(id, 'SIGTERM'),
      onBeforeSpawn: (id, src) => this.pendingSpawnSourceByParent.set(id, src),
      onAfterSpawn: (id) => this.pendingSpawnSourceByParent.delete(id),
    })
    const tracked = promise.then(
      () => undefined,
      () => undefined,
    )
    this.activeExpansions.add(tracked)
    return promise.finally(() => {
      if (addedExpanding) {
        this.expandingAgentIds.delete(agentId)
      }
      this.activeExpansions.delete(tracked)
    })
  }

  async acceptHumanGate(
    proposalId: string,
    options: { readonly strategy?: RepoPromotionStrategy; readonly outputDir?: string } = {},
  ): Promise<void> {
    this.requireActiveRunId()
    await this.evaluator.acceptHumanGate(proposalId, options)
  }

  async steerHumanGate(proposalId: string, feedback: string): Promise<void> {
    this.requireActiveRunId()
    await this.evaluator.steerHumanGate(proposalId, feedback)
  }

  async expandHumanGate(
    proposalId: string,
    customChildren?: readonly SpawnChildSpec[],
  ): Promise<SpawnChildrenToolResult> {
    this.requireActiveRunId()
    return this.evaluator.expandHumanGate(proposalId, (targetAgentId) =>
      this.expandAgent(targetAgentId, customChildren, 'human_gate'),
    )
  }

  async acceptCurrentBest(
    options: { readonly strategy?: RepoPromotionStrategy; readonly outputDir?: string } = {},
  ): Promise<void> {
    const { proposal, stopReason } = resolveCurrentBestProposalForAccept(
      this.store,
      this.requireActiveRunId(),
    )
    await this.triggerImmediateResolution({
      proposalId: proposal.id,
      outcome: 'accepted',
      stopReason,
      ...(options.strategy !== undefined ? { promotionStrategy: options.strategy } : {}),
      ...(options.outputDir !== undefined ? { outputDir: options.outputDir } : {}),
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
    this.finishOutcome = 'paused'
    this.finishStopReason = reason
    this.runActive = false
    this.runAbortController.abort(reason)
    this.semaphore.cancelAllQueued(reason)
    this.runner.signalStopAll('SIGTERM')
    this.store.resetOrphanedRunningAgents(this.runId, { recordEvent: true })
    this.resolveRunLoop?.()
  }

  async cancel(reason = 'Cancelled by user'): Promise<void> {
    if (this.finished || this.runId === null) {
      return
    }
    const run = this.store.getRun(this.runId)
    if (this.options.promoteBestOnCancel && run !== null && run.verifyMode === 'numeric') {
      const best = resolveBestVerifiedProposal(this.store, run)
      if (best !== null) {
        await this.triggerImmediateResolution({
          proposalId: best.id,
          outcome: 'best_of_sprawl',
          stopReason: `${reason} — promoting current best proposal ${best.id}`,
        })
        return
      }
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
    const { run } = initialized
    this.lastProcessedEventId = initialized.lastProcessedEventId
    this.runId = run.id
    this.resetWaveRuntimeState()

    this.initializeSubsystems(run)
    await this.mcpServer?.start()

    this.emit({
      type: 'run_started',
      runId: run.id,
      timestamp: nowIso(this.clock),
      run,
      resumed: isResume,
    })

    return this.runUntilFinished(run.id, () =>
      recovery.bootstrapOrRecoverRun({
        isResume,
        store: this.store,
        workspaceManager: this.workspaceManager,
        config: this.config,
        run,
        router: this.router,
        evaluator: this.evaluator,
        profileHealth: this.profileHealth,
        autoApproveHumanGate: this.options.autoApproveHumanGate ?? this.config.headless,
        ...(this.options.rootHypotheses !== undefined
          ? { rootHypotheses: this.options.rootHypotheses }
          : {}),
        ...(this.clock !== undefined ? { clock: this.clock } : {}),
        emit: (event) => this.emit(event),
        scheduleLaunch: (agentId, resumed) =>
          this.scheduleAgentLaunch(agentId, { resumed, priority: 0 }),
        scheduleWake: (agentId, reason, priority) =>
          this.scheduleAgentWake(agentId, reason, priority),
      }),
    )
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
    const { run } = initialized
    if (initialized.effectiveConfig !== undefined) {
      this.config = initialized.effectiveConfig
    }
    this.lastProcessedEventId = initialized.lastProcessedEventId
    this.runId = run.id
    this.resetWaveRuntimeState({
      ...(options.promotionStrategy !== undefined
        ? { promotionStrategy: options.promotionStrategy }
        : {}),
      ...(options.outputDir !== undefined ? { outputDir: options.outputDir } : {}),
      isFollowUp: true,
    })

    this.initializeSubsystems(run)
    await this.mcpServer?.start()

    this.emit({
      type: 'run_started',
      runId: run.id,
      timestamp: nowIso(this.clock),
      run,
      resumed: true,
      followUp: true,
    })

    return this.runUntilFinished(run.id, async () => {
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
    const { agentId, trackingSet, priority, resumed, isWake } = params
    trackingSet.add(agentId)

    const task = (async () => {
      try {
        await this.semaphore.acquire(agentId, {
          priority,
          signal: this.runAbortController.signal,
        })
      } catch (error) {
        if (error instanceof SemaphoreCancelledError) {
          return
        }
        throw error
      } finally {
        trackingSet.delete(agentId)
      }

      if (!this.runActive || this.finished || this.expandingAgentIds.has(agentId)) {
        this.semaphore.release(agentId)
        return
      }

      const fresh = this.store.getAgent(agentId)
      if (fresh === null || fresh.status !== 'queued') {
        this.semaphore.release(agentId)
        return
      }

      let startedTurn = false
      try {
        startedTurn = await this.runner.startOrWakeAgent(agentId, { resumed, isWake })
      } catch (error) {
        this.semaphore.release(agentId)
        throw error
      }
      if (!startedTurn) {
        this.requestQuiescenceCheck()
      }
    })()

    this.trackBackgroundTask(task)
  }

  private scheduleAgentLaunch(
    agentId: string,
    options: { readonly resumed: boolean; readonly priority: number },
  ): void {
    if (
      !this.runActive ||
      this.finished ||
      this.scheduledAgents.has(agentId) ||
      this.expandingAgentIds.has(agentId)
    ) {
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
    if (!this.runActive || this.finished || this.runId === null) {
      return
    }
    const agent = this.store.getAgent(agentId)
    if (agent === null || agent.status === 'running' || TERMINAL_AGENT_STATUSES.has(agent.status)) {
      return
    }
    if (
      this.scheduledAgents.has(agentId) ||
      this.pendingWakeAgents.has(agentId) ||
      this.expandingAgentIds.has(agentId) ||
      this.semaphore.hasActive(agentId) ||
      this.router.isInTurn(agentId)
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

  private async handleWatchdogStall(decision: WatchdogStallDecision): Promise<void> {
    const runId = this.runId
    if (runId === null || !this.runActive || this.finished) {
      return
    }

    recordWatchdogStallDetected({
      runId,
      store: this.store,
      decision,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
    })

    if (decision.action === 'wake_parent' && decision.parentAgentId !== null) {
      this.watchdog.recordCoordinatorProgress(decision.parentAgentId)
      await notifyParentOfChildStall({
        runId,
        store: this.store,
        semaphore: this.semaphore,
        router: this.router,
        child: decision.agent,
        parentAgentId: decision.parentAgentId,
        reason: decision.reason,
        detail: decision.detail,
        ...(this.clock !== undefined ? { clock: this.clock } : {}),
        emit: (event) => this.emit(event),
        hasLiveSession: (id) => this.runner.hasLiveSession(id),
        stopAgent: (id) => this.runner.stopAgent(id, 'SIGTERM'),
        isRunActive: () => this.runActive && !this.finished,
        scheduleWake: (agentId, reason, priority) =>
          this.scheduleAgentWake(agentId, reason, priority),
      })
      return
    }

    if (decision.action === 'auto_expand') {
      if (this.expandingAgentIds.has(decision.agent.id)) {
        return
      }
      this.expandingAgentIds.add(decision.agent.id)
      const expansion = (async () => {
        try {
          this.watchdog.recordAutoExpansion(decision.agent.id)
          await this.expandAgent(decision.agent.id, undefined, 'watchdog')
        } catch {
          if (!this.runActive || this.finished || this.runAbortController.signal.aborted) {
            return
          }
          await this.markBranchExhausted(decision.agent.id, true)
        }
      })().finally(() => {
        this.expandingAgentIds.delete(decision.agent.id)
        this.activeExpansions.delete(expansion)
        this.requestQuiescenceCheck()
      })
      this.activeExpansions.add(expansion)
      this.trackBackgroundTask(expansion)
      return
    }

    await this.markBranchExhausted(decision.agent.id, decision.reason === 'time_budget_exceeded')
    this.requestQuiescenceCheck()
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

  private async runWatchdogTick(): Promise<void> {
    if (!this.runActive || this.finished || this.runId === null) {
      return
    }
    if (!this.store.isOpen) {
      this.stopWatchdogTimer()
      return
    }
    try {
      let reconciledCleanly = true
      await this.reconcileOutOfProcessEvents().catch(() => {
        reconciledCleanly = false
      })
      if (!this.runActive || this.finished || !this.store.isOpen) {
        return
      }
      this.runner.reconcileCompletedLiveSessions()
      const sweep = this.watchdog.sweep()
      if (sweep.capViolation !== null) {
        this.emitCapReached(sweep.capViolation.cap, sweep.capViolation.detail)
        await this.finalizeOnCapOrExhaustion(sweep.capViolation.detail)
        return
      }
      for (const stall of sweep.stalls) {
        await this.handleWatchdogStall(stall)
      }
      if (reconciledCleanly) {
        this.requestQuiescenceCheck()
      }
    } catch {
      if (!this.store.isOpen) {
        this.stopWatchdogTimer()
      }
    }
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

  private async checkQuiescence(): Promise<void> {
    const runId = this.runId
    if (runId === null || !this.runActive || this.finished) {
      return
    }
    const run = this.store.getRun(runId)
    if (run === null || run.status !== 'running') {
      return
    }
    if (
      this.bootstrapping ||
      this.reconcileCoalescer.isInFlight ||
      this.semaphore.activeCount > 0 ||
      this.semaphore.queuedCount > 0 ||
      this.scheduledAgents.size > 0 ||
      this.pendingWakeAgents.size > 0 ||
      this.evaluator.inFlightCount > 0 ||
      this.activeExpansions.size > 0
    ) {
      return
    }

    const unreconciledEvents = this.store.listEvents(runId, {
      afterId: this.lastProcessedEventId,
    })
    if (unreconciledEvents.some((event) => !this.handledEventIds.has(event.id))) {
      void this.reconcileOutOfProcessEvents().catch(() => {})
      return
    }

    await evaluateSwarmQuiescence({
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
    })
  }

  private async triggerImmediateResolution(params: {
    readonly proposalId: string
    readonly outcome: 'solved' | 'accepted' | 'best_of_sprawl'
    readonly stopReason: string
    readonly promotionStrategy?: RepoPromotionStrategy
    readonly outputDir?: string
  }): Promise<void> {
    if (this.finished || this.finishOutcome !== null || this.runId === null) {
      return
    }
    this.winningProposalId = params.proposalId
    if (params.promotionStrategy !== undefined) {
      this.winningPromotionStrategy = params.promotionStrategy
    }
    if (params.outputDir !== undefined) {
      this.winningOutputDir = params.outputDir
    }

    const winningProposal = this.store.getProposal(params.proposalId)
    const winnerAgentId = winningProposal?.agentId ?? null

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
    const decision = resolveCapOrExhaustionOutcome(this.store, run, reason)
    if (decision.kind === 'best_of_sprawl') {
      await this.triggerImmediateResolution({
        proposalId: decision.proposalId,
        outcome: 'best_of_sprawl',
        stopReason: decision.stopReason,
      })
      return
    }
    this.haltRunExecution({ outcome: decision.outcome, stopReason: reason, runStatus: 'failed' })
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
    cancelRemainingNonTerminalAgents({
      runId: this.runId,
      store: this.store,
      ...(params.excludeAgentId !== undefined ? { excludeAgentId: params.excludeAgentId } : {}),
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
    })
    this.store.updateRunStatus(this.runId, params.runStatus)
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
        // Isolate listener exceptions so orchestration never crashes on UI/observer errors.
      }
    }
  }

  private trackBackgroundTask(task: Promise<void>): void {
    this.activeTasks.add(task)
    void task
      .catch(() => {
        // Errors inside background tasks are handled inside their own try/catch blocks.
      })
      .finally(() => {
        this.activeTasks.delete(task)
      })
  }
}

export function createSwarmOrchestrator(options: SwarmOrchestratorOptions): SwarmOrchestrator {
  return new SwarmOrchestrator(options)
}
