import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { LocalMcpServer } from '@/mcp/server'
import { SprawlToolService } from '@/mcp/tool-service'
import type {
  BranchPrunedEvent,
  ChildrenSpawnedEvent,
  MessagePostedEvent,
  SolutionProposedEvent,
  SpawnChildSpec,
  SpawnChildrenToolResult,
} from '@/mcp/types'
import { AgentRunner } from '@/orchestrator/agent-runner'
import {
  allocateChildAgentId,
  applyRuntimeGuardrails,
  buildMcpHarnessPool,
  type RuntimeGuardrailPatch,
  buildOrchestratorSnapshot,
  cancelRemainingNonTerminalAgents,
  completeWinningAgent,
  evaluateSwarmQuiescence,
  expandBranch,
  markAgentBranchExhausted,
  notifyParentOfAgentFailure,
  notifyParentOfChildStall,
  notifyParentOfSolutionProposal,
  pruneBranchManually,
  recordCapReached,
  recordMessageWatchdogProgress,
  recordWatchdogStallDetected,
  resolveBestVerifiedProposal,
  resolveCapOrExhaustionOutcome,
  resolveCurrentBestProposalForAccept,
  steerRun,
  terminatePrunedAgentSubtree,
} from '@/orchestrator/controls'
import { ProposalEvaluator } from '@/orchestrator/evaluator'
import { completeRunFinalization, flushSqliteWal } from '@/orchestrator/finalizer'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import * as recovery from '@/orchestrator/recovery'
import { MessageRouter } from '@/orchestrator/router'
import { ConcurrencySemaphore, SemaphoreCancelledError } from '@/orchestrator/semaphore'
import {
  DEFAULT_WATCHDOG_INTERVAL_MS,
  OrchestratorError,
  resolveDriverMap,
  type CapKind,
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
  private readonly config: ResolvedRunConfig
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

  private resolveRunLoop: (() => void) | null = null
  private runPromise: Promise<OrchestratorRunResult> | null = null
  private quiescenceQueued = false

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
    return applyRuntimeGuardrails({
      runId: this.requireActiveRunId(),
      store: this.store,
      semaphore: this.semaphore,
      watchdog: this.watchdog,
      patch,
    })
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
    this.runActive = true

    this.initializeSubsystems(run)
    await this.mcpServer?.start()

    this.emit({
      type: 'run_started',
      runId: run.id,
      timestamp: nowIso(this.clock),
      run,
      resumed: isResume,
    })

    try {
      this.bootstrapping = true
      try {
        if (isResume) {
          await recovery.recoverResumedRunState({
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
          })
        } else {
          await recovery.bootstrapRootCohort({
            store: this.store,
            workspaceManager: this.workspaceManager,
            config: this.config,
            run,
            profileHealth: this.profileHealth,
            ...(this.options.rootHypotheses !== undefined
              ? { rootHypotheses: this.options.rootHypotheses }
              : {}),
            ...(this.clock !== undefined ? { clock: this.clock } : {}),
            emit: (event) => this.emit(event),
            scheduleLaunch: (agentId, resumed) =>
              this.scheduleAgentLaunch(agentId, { resumed, priority: 0 }),
          })
        }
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

      return await this.completeAndTeardown(run.id)
    } catch (error) {
      this.runAbortController.abort(error instanceof Error ? error.message : String(error))
      await this.teardownRuntime('fatal_error')
      flushSqliteWal(this.store)
      throw error
    }
  }

  private initializeSubsystems(run: RunRecord): void {
    this.semaphore = new ConcurrencySemaphore(run.maxConcurrent)
    this.router = new MessageRouter({
      store: this.store,
      runId: run.id,
      onWakeAgent: (request) => {
        this.scheduleAgentWake(request.agentId, request.reason, request.priority)
      },
    })
    this.watchdog = new SwarmWatchdog({
      store: this.store,
      runId: run.id,
      ...(this.options.watchdog !== undefined ? { config: this.options.watchdog } : {}),
      ...(this.config.maxTimeMs !== undefined ? { maxTimeMs: this.config.maxTimeMs } : {}),
      ...(this.config.maxCost !== undefined ? { maxCostUsd: this.config.maxCost } : {}),
      startedAtMs: this.startedAtMs,
      nowMs: this.nowMs,
    })

    this.profileHealth = ProfileHealthTracker.fromStore(this.store, run.id)

    this.evaluator = new ProposalEvaluator({
      runId: run.id,
      store: this.store,
      workspaceManager: this.workspaceManager,
      drivers: this.drivers,
      config: this.config,
      semaphore: this.semaphore,
      router: this.router,
      watchdog: this.watchdog,
      profileHealth: this.profileHealth,
      signal: this.runAbortController.signal,
      autoApproveHumanGate: this.options.autoApproveHumanGate ?? this.config.headless,
      ...(this.options.verifierTimeoutMs !== undefined
        ? { verifierTimeoutMs: this.options.verifierTimeoutMs }
        : {}),
      ...(this.options.criticTimeoutMs !== undefined
        ? { criticTimeoutMs: this.options.criticTimeoutMs }
        : {}),
      ...(this.options.env !== undefined ? { env: this.options.env } : {}),
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      callbacks: {
        emit: (event) => this.emit(event),
        isRunActive: () => this.runActive && !this.finished,
        onScheduleWake: (agentId, reason, priority) =>
          this.scheduleAgentWake(agentId, reason, priority),
        onRequestQuiescenceCheck: () => this.requestQuiescenceCheck(),
        onImmediateWinner: (params) => this.triggerImmediateResolution(params),
      },
    })

    this.toolService = new SprawlToolService({
      store: this.store,
      harnessPool: buildMcpHarnessPool(this.config),
      getUnhealthyProfiles: () => this.profileHealth.getUnhealthyProfiles(),
      childIdFactory: (parent, index) => allocateChildAgentId(this.store, parent, index),
      callbacks: {
        createChildWorkspace: async (request) => {
          const workspace = await this.workspaceManager.createChildWorkspace(
            request.parent.id,
            request.childId,
          )
          return workspace.path
        },
        cleanupChildWorkspace: async (request) => {
          await this.workspaceManager.removeAgentWorkspace(request.childId)
        },
        terminateAgentSubtree: async (agentIds, reason) => {
          this.markStoreEventHandled('branch_pruned', (payload) => {
            const pruned = payload['prunedAgentIds']
            return (
              payload['reason'] === reason &&
              Array.isArray(pruned) &&
              pruned.length === agentIds.length &&
              agentIds.every((id) => pruned.includes(id))
            )
          })
          await this.terminateAndCleanupPrunedAgents(agentIds, reason)
        },
        onMessagePosted: (event) => this.handleMessagePosted(event),
        onChildrenSpawned: (event) => this.handleChildrenSpawned(event),
        onBranchPruned: (event) => this.handleBranchPruned(event),
        onSolutionProposed: (event) => this.handleSolutionProposed(event),
      },
    })

    this.mcpServer = new LocalMcpServer({
      service: this.toolService,
      defaultRunId: run.id,
      ...(this.options.mcpHost !== undefined ? { host: this.options.mcpHost } : {}),
      ...(this.options.mcpPort !== undefined ? { port: this.options.mcpPort } : {}),
    })

    this.runner = new AgentRunner({
      runId: run.id,
      store: this.store,
      workspaceManager: this.workspaceManager,
      drivers: this.drivers,
      config: this.config,
      semaphore: this.semaphore,
      router: this.router,
      watchdog: this.watchdog,
      profileHealth: this.profileHealth,
      ...(this.options.ctlBinDir !== undefined ? { ctlBinDir: this.options.ctlBinDir } : {}),
      ...(this.options.env !== undefined ? { extraEnv: this.options.env } : {}),
      ...(this.options.stopGraceMs !== undefined ? { stopGraceMs: this.options.stopGraceMs } : {}),
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      callbacks: {
        emit: (event) => this.emit(event),
        getMcpEndpointUrl: (agentId) => this.mcpServer?.getAgentEndpointUrl(agentId, run.id) ?? '',
        isRunActive: () => this.runActive && !this.finished,
        isAgentExpanding: (agentId) => this.expandingAgentIds.has(agentId),
        onReconcileStore: () => this.reconcileOutOfProcessEvents(),
        onCheckRunCaps: () => this.checkAndHandleRunCaps(),
        onStallDetected: (decision) => this.handleWatchdogStall(decision),
        onAgentFailed: (agent, detail) => this.handleAgentFailed(agent, detail),
        onAgentSlept: () => this.requestQuiescenceCheck(),
        onSessionExited: () => this.requestQuiescenceCheck(),
        onScheduleWake: (agentId, reason, priority) =>
          this.scheduleAgentWake(agentId, reason, priority),
      },
    })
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

  private handleMessagePosted(event: MessagePostedEvent): void {
    this.markStoreEventHandled(
      'message_posted',
      (payload) => payload['messageId'] === event.message.id,
    )
    this.emit({
      type: 'message_posted',
      runId: event.runId,
      timestamp: nowIso(this.clock),
      message: event.message,
      channelKind: event.channel.kind,
      channelName: event.channel.name,
    })

    recordMessageWatchdogProgress(
      this.store,
      this.watchdog,
      event.channel,
      event.agentId,
      event.message.body,
    )

    this.router.routeMessagePosted({
      channel: event.channel,
      message: event.message,
      senderAgentId: event.agentId,
    })
  }

  private handleChildrenSpawned(event: ChildrenSpawnedEvent): void {
    const firstChildId = event.children[0]?.id
    this.markStoreEventHandled(
      'children_spawned',
      (payload) =>
        payload['parentId'] === event.parent.id &&
        Array.isArray(payload['childIds']) &&
        (firstChildId === undefined || payload['childIds'].includes(firstChildId)),
    )
    this.router.markSpawnedChildrenInTurn(event.parent.id)
    this.watchdog.recordProgress(event.parent.id)
    this.notifiedAllChildrenDoneParents.delete(event.parent.id)

    const source = this.pendingSpawnSourceByParent.get(event.parent.id) ?? 'agent'
    this.pendingSpawnSourceByParent.delete(event.parent.id)

    this.emit({
      type: 'children_spawned',
      runId: event.runId,
      timestamp: nowIso(this.clock),
      parentId: event.parent.id,
      scopedChannelId: event.scopedChannel.id,
      children: event.children,
      source,
    })

    for (const child of event.children) {
      this.emit({
        type: 'agent_spawned',
        runId: event.runId,
        timestamp: nowIso(this.clock),
        agent: child,
      })
      this.scheduleAgentLaunch(child.id, { resumed: false, priority: 0 })
    }
  }

  private handleBranchPruned(event: BranchPrunedEvent): void {
    this.markStoreEventHandled(
      'branch_pruned',
      (payload) =>
        payload['targetAgentId'] === event.targetAgentId && payload['reason'] === event.reason,
    )
    if (event.parentAgentId !== null) {
      this.watchdog.refreshParentWaitClock(event.parentAgentId)
    }
    this.emit({
      type: 'branch_pruned',
      runId: event.runId,
      timestamp: nowIso(this.clock),
      parentAgentId: event.parentAgentId,
      targetAgentId: event.targetAgentId,
      prunedAgentIds: event.prunedAgents.map((agent) => agent.id),
      reason: event.reason,
    })
    this.requestQuiescenceCheck()
  }

  private handleSolutionProposed(event: SolutionProposedEvent): void {
    this.markStoreEventHandled(
      'solution_proposed',
      (payload) => payload['proposalId'] === event.proposal.id,
    )
    this.watchdog.recordProposalSubmitted(event.proposal.agentId)
    this.emit({
      type: 'proposal_created',
      runId: event.runId,
      timestamp: nowIso(this.clock),
      proposal: event.proposal,
    })

    notifyParentOfSolutionProposal(this.store, this.router, event.proposal)
    this.evaluator.triggerEvaluation(event.proposal)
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
      this.watchdog.refreshParentWaitClock(decision.parentAgentId)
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

  private async reconcileOutOfProcessEvents(): Promise<void> {
    if (this.runId === null || !this.runActive || this.finished) {
      return
    }
    this.lastProcessedEventId = await recovery.reconcileStoreEvents({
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
      terminatePruned: (agentIds, reason) => this.terminateAndCleanupPrunedAgents(agentIds, reason),
    })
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
      await this.reconcileOutOfProcessEvents().catch(() => {})
      if (!this.runActive || this.finished || !this.store.isOpen) {
        return
      }
      const sweep = this.watchdog.sweep()
      if (sweep.capViolation !== null) {
        this.emitCapReached(sweep.capViolation.cap, sweep.capViolation.detail)
        await this.finalizeOnCapOrExhaustion(sweep.capViolation.detail)
        return
      }
      for (const stall of sweep.stalls) {
        await this.handleWatchdogStall(stall)
      }
      this.requestQuiescenceCheck()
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
      void this.checkQuiescence()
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
      this.semaphore.activeCount > 0 ||
      this.semaphore.queuedCount > 0 ||
      this.scheduledAgents.size > 0 ||
      this.pendingWakeAgents.size > 0 ||
      this.evaluator.inFlightCount > 0 ||
      this.activeExpansions.size > 0
    ) {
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
    this.winningPromotionStrategy = params.promotionStrategy
    this.winningOutputDir = params.outputDir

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
    await Promise.allSettled([...this.activeTasks, ...this.activeExpansions])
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
