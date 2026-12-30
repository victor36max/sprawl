import { randomUUID } from 'node:crypto'
import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { LocalMcpServer } from '@/mcp/server'
import { SprawlToolService } from '@/mcp/tool-service'
import type {
  BranchPrunedEvent,
  ChildrenSpawnedEvent,
  HarnessPoolProfile,
  MessagePostedEvent,
  SolutionProposedEvent,
  SpawnChildSpec,
  SpawnChildrenToolResult,
} from '@/mcp/types'
import { AgentRunner } from '@/orchestrator/agent-runner'
import {
  buildOrchestratorSnapshot,
  cancelRemainingNonTerminalAgents,
  evaluateSwarmQuiescence,
  expandBranch,
  pruneBranchManually,
  steerRun,
} from '@/orchestrator/controls'
import { ProposalEvaluator } from '@/orchestrator/evaluator'
import { completeRunFinalization, flushSqliteWal } from '@/orchestrator/finalizer'
import { formatParentChildCompletionAlert, formatParentStallAlert } from '@/orchestrator/prompts'
import {
  bootstrapRootCohort,
  initializeNewRunRecord,
  initializeResumedRunRecord,
  reconcileStoreEvents,
  recoverResumedRunState,
} from '@/orchestrator/recovery'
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
      agentId,
      reason,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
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
    return expandBranch({
      runId: this.requireActiveRunId(),
      store: this.store,
      workspaceManager: this.workspaceManager,
      drivers: this.drivers,
      config: this.config,
      semaphore: this.semaphore,
      scheduledAgents: this.scheduledAgents,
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
      signal: this.runAbortController.signal,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
      emitCapReached: (cap, detail) => this.emitCapReached(cap, detail),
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
    const targetAgentId = this.evaluator.prepareHumanGateExpansion(proposalId)
    const spawned = await this.expandAgent(targetAgentId, customChildren, 'human_gate')
    this.requestQuiescenceCheck()
    return spawned
  }

  async acceptCurrentBest(
    options: { readonly strategy?: RepoPromotionStrategy; readonly outputDir?: string } = {},
  ): Promise<void> {
    const runId = this.requireActiveRunId()
    const run = this.store.getRun(runId)
    if (run === null) {
      throw new OrchestratorError('RUN_NOT_FOUND', `Run "${runId}" not found`)
    }
    const best =
      run.winnerProposalId !== null
        ? this.store.getProposal(run.winnerProposalId)
        : this.store.getBestVerifiedProposal(runId, run.verifyDirection ?? 'max')
    if (best === null) {
      throw new OrchestratorError(
        'PROPOSAL_NOT_FOUND',
        'No verified best proposal is available to accept yet',
      )
    }

    await this.triggerImmediateResolution({
      proposalId: best.id,
      outcome: 'accepted',
      stopReason: `Accepted current best proposal ${best.id} (score: ${String(best.verifierScore ?? 'n/a')})`,
      ...(options.strategy !== undefined ? { promotionStrategy: options.strategy } : {}),
      ...(options.outputDir !== undefined ? { outputDir: options.outputDir } : {}),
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
      const best =
        run.winnerProposalId !== null
          ? this.store.getProposal(run.winnerProposalId)
          : this.store.getBestVerifiedProposal(this.runId, run.verifyDirection ?? 'max')
      if (best !== null) {
        await this.triggerImmediateResolution({
          proposalId: best.id,
          outcome: 'best_of_sprawl',
          stopReason: `${reason} — promoting current best proposal ${best.id}`,
        })
        return
      }
    }

    this.finishOutcome = 'cancelled'
    this.finishStopReason = reason
    this.runActive = false
    this.runAbortController.abort(reason)
    this.semaphore.cancelAllQueued(reason)
    this.runner.signalStopAll('SIGTERM')
    cancelRemainingNonTerminalAgents({
      runId: this.runId,
      store: this.store,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
    })
    this.store.updateRunStatus(this.runId, 'cancelled')
    this.resolveRunLoop?.()
  }

  private async executeRunLifecycle(): Promise<OrchestratorRunResult> {
    this.startedAtMs = this.nowMs()
    await this.workspaceManager.init()

    const isResume = this.options.resume === true
    let run: RunRecord
    if (isResume) {
      const resumed = initializeResumedRunRecord({
        store: this.store,
        workspaceManager: this.workspaceManager,
        runId: this.options.runId,
      })
      run = resumed.run
      this.lastProcessedEventId = resumed.lastProcessedEventId
    } else {
      run = initializeNewRunRecord({
        store: this.store,
        workspaceManager: this.workspaceManager,
        config: this.config,
        prompt: this.options.prompt,
        runId: this.options.runId,
      })
    }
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
          await recoverResumedRunState({
            store: this.store,
            workspaceManager: this.workspaceManager,
            config: this.config,
            run,
            router: this.router,
            evaluator: this.evaluator,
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
          await bootstrapRootCohort({
            store: this.store,
            workspaceManager: this.workspaceManager,
            config: this.config,
            run,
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
      this.runActive = false
      this.runAbortController.abort(error instanceof Error ? error.message : String(error))
      this.stopWatchdogTimer()
      this.semaphore.cancelAllQueued('fatal_error')
      await this.runner.stopAll('SIGTERM').catch(() => {})
      await this.mcpServer?.close().catch(() => {})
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

    this.evaluator = new ProposalEvaluator({
      runId: run.id,
      store: this.store,
      workspaceManager: this.workspaceManager,
      drivers: this.drivers,
      config: this.config,
      semaphore: this.semaphore,
      router: this.router,
      watchdog: this.watchdog,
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
        getMcpEndpointUrl: (agentId) => this.mcpServer?.getAgentEndpointUrl(agentId, run.id) ?? '',
        isRunActive: () => this.runActive && !this.finished,
        onScheduleWake: (agentId, reason, priority) =>
          this.scheduleAgentWake(agentId, reason, priority),
        onRequestQuiescenceCheck: () => this.requestQuiescenceCheck(),
        onImmediateWinner: (params) => this.triggerImmediateResolution(params),
      },
    })

    const mcpPool: readonly HarnessPoolProfile[] = this.config.pool.profiles.map((profile) => ({
      name: profile.name,
      harness: profile.harness,
      model: profile.model ?? null,
    }))

    this.toolService = new SprawlToolService({
      store: this.store,
      harnessPool: mcpPool,
      childIdFactory: (parent, index) => this.allocateChildId(parent, index),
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
      ...(this.options.ctlBinDir !== undefined ? { ctlBinDir: this.options.ctlBinDir } : {}),
      ...(this.options.env !== undefined ? { extraEnv: this.options.env } : {}),
      ...(this.options.stopGraceMs !== undefined ? { stopGraceMs: this.options.stopGraceMs } : {}),
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      callbacks: {
        emit: (event) => this.emit(event),
        getMcpEndpointUrl: (agentId) => this.mcpServer?.getAgentEndpointUrl(agentId, run.id) ?? '',
        isRunActive: () => this.runActive && !this.finished,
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

  private allocateChildId(parent: AgentRecord, index: number): string {
    let seq = index + 1
    for (;;) {
      const candidate = `${parent.id}.${String(seq)}`
      if (candidate.length <= 100 && this.store.getAgent(candidate) === null) {
        return candidate
      }
      if (candidate.length > 100) {
        return `a-${randomUUID().replace(/-/g, '').slice(0, 10)}`
      }
      seq += 1
    }
  }

  private scheduleAgentLaunch(
    agentId: string,
    options: { readonly resumed: boolean; readonly priority: number },
  ): void {
    if (!this.runActive || this.finished || this.scheduledAgents.has(agentId)) {
      return
    }
    this.scheduledAgents.add(agentId)

    const task = (async () => {
      try {
        await this.semaphore.acquire(agentId, {
          priority: options.priority,
          signal: this.runAbortController.signal,
        })
      } catch (error) {
        if (error instanceof SemaphoreCancelledError) {
          return
        }
        throw error
      } finally {
        this.scheduledAgents.delete(agentId)
      }

      if (!this.runActive || this.finished) {
        this.semaphore.release(agentId)
        return
      }

      const startedTurn = await this.runner.startOrWakeAgent(agentId, {
        resumed: options.resumed,
        isWake: false,
      })
      if (!startedTurn) {
        this.semaphore.release(agentId)
        this.requestQuiescenceCheck()
      }
    })()

    this.trackBackgroundTask(task)
  }

  private scheduleAgentWake(agentId: string, _reason: string, priority: number): void {
    if (!this.runActive || this.finished) {
      return
    }
    const agent = this.store.getAgent(agentId)
    if (agent === null || TERMINAL_AGENT_STATUSES.has(agent.status)) {
      return
    }
    if (
      this.scheduledAgents.has(agentId) ||
      this.pendingWakeAgents.has(agentId) ||
      this.router.isInTurn(agentId)
    ) {
      return
    }
    this.pendingWakeAgents.add(agentId)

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
        this.pendingWakeAgents.delete(agentId)
      }

      if (!this.runActive || this.finished) {
        this.semaphore.release(agentId)
        return
      }

      const fresh = this.store.getAgent(agentId)
      if (fresh === null || TERMINAL_AGENT_STATUSES.has(fresh.status)) {
        this.semaphore.release(agentId)
        return
      }

      const startedTurn = await this.runner.startOrWakeAgent(agentId, {
        resumed: true,
        isWake: true,
      })
      if (!startedTurn) {
        this.semaphore.release(agentId)
        this.requestQuiescenceCheck()
      }
    })()

    this.trackBackgroundTask(task)
  }

  private handleMessagePosted(event: MessagePostedEvent): void {
    this.emit({
      type: 'message_posted',
      runId: event.runId,
      timestamp: nowIso(this.clock),
      message: event.message,
      channelKind: event.channel.kind,
      channelName: event.channel.name,
    })

    if (event.channel.kind === 'findings') {
      this.watchdog.recordFindingPosted(event.agentId, event.message.body)
    }

    this.router.routeMessagePosted({
      channel: event.channel,
      message: event.message,
      senderAgentId: event.agentId,
    })
  }

  private handleChildrenSpawned(event: ChildrenSpawnedEvent): void {
    this.router.markSpawnedChildrenInTurn(event.parent.id)
    this.watchdog.recordProgress(event.parent.id)
    this.notifiedAllChildrenDoneParents.delete(event.parent.id)

    this.emit({
      type: 'children_spawned',
      runId: event.runId,
      timestamp: nowIso(this.clock),
      parentId: event.parent.id,
      scopedChannelId: event.scopedChannel.id,
      children: event.children,
      source: 'agent',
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
    this.emit({
      type: 'proposal_created',
      runId: event.runId,
      timestamp: nowIso(this.clock),
      proposal: event.proposal,
    })

    const proposer = this.store.getAgent(event.agentId)
    if (proposer !== null && proposer.parentId !== null) {
      const parent = this.store.getAgent(proposer.parentId)
      if (parent !== null && parent.status === 'sleeping') {
        this.router.enqueueDirectPrompt(
          parent.id,
          `Child branch \`${proposer.id}\` called \`propose_solution\` (${event.proposal.id}): ${event.proposal.summary}`,
          { reason: 'child_proposed_solution', priority: 12 },
        )
      }
    }

    this.evaluator.triggerEvaluation(event.proposal)
  }

  private async handleWatchdogStall(decision: WatchdogStallDecision): Promise<void> {
    const runId = this.runId
    if (runId === null || !this.runActive || this.finished) {
      return
    }

    this.store.appendEvent({
      runId,
      agentId: decision.agent.id,
      kind: 'watchdog_stall_detected',
      payload: {
        reason: decision.reason,
        action: decision.action,
        detail: decision.detail,
        parentAgentId: decision.parentAgentId,
      },
    })

    this.emit({
      type: 'watchdog_stall_detected',
      runId,
      timestamp: nowIso(this.clock),
      agentId: decision.agent.id,
      reason: decision.reason,
      action: decision.action,
    })

    if (decision.action === 'wake_parent' && decision.parentAgentId !== null) {
      this.router.enqueueDirectPrompt(
        decision.parentAgentId,
        formatParentStallAlert({
          child: decision.agent,
          reason: decision.reason,
          detail: decision.detail,
        }),
        { reason: 'child_stalled', priority: 15 },
      )
      this.scheduleAgentWake(decision.parentAgentId, 'child_stalled', 15)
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
          this.markBranchExhausted(decision.agent.id)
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

    this.markBranchExhausted(decision.agent.id)
    this.requestQuiescenceCheck()
  }

  private markBranchExhausted(agentId: string): void {
    const runId = this.runId
    if (runId === null) {
      return
    }
    const agent = this.store.getAgent(agentId)
    if (agent === null || TERMINAL_AGENT_STATUSES.has(agent.status)) {
      return
    }
    const previousStatus = agent.status
    const updated = this.store.transitionAgentStatus(agent.id, 'completed')
    this.emit({
      type: 'agent_status_changed',
      runId,
      timestamp: nowIso(this.clock),
      agent: updated,
      previousStatus,
    })
  }

  private async handleAgentFailed(agent: AgentRecord, detail: string): Promise<void> {
    if (agent.parentId !== null) {
      const parent = this.store.getAgent(agent.parentId)
      if (parent !== null && !TERMINAL_AGENT_STATUSES.has(parent.status)) {
        this.router.enqueueDirectPrompt(
          parent.id,
          formatParentChildCompletionAlert({ child: agent, status: 'failed', detail }),
          { reason: 'child_failed', priority: 14 },
        )
        this.scheduleAgentWake(parent.id, 'child_failed', 14)
      }
    }
    this.requestQuiescenceCheck()
  }

  private async reconcileOutOfProcessEvents(): Promise<void> {
    if (this.runId === null || !this.runActive || this.finished) {
      return
    }
    this.lastProcessedEventId = await reconcileStoreEvents({
      runId: this.runId,
      store: this.store,
      workspaceManager: this.workspaceManager,
      router: this.router,
      watchdog: this.watchdog,
      evaluator: this.evaluator,
      handledEventIds: this.handledEventIds,
      lastProcessedEventId: this.lastProcessedEventId,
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
      markBranchExhausted: (agentId) => this.markBranchExhausted(agentId),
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
    this.finishOutcome = params.outcome
    this.finishStopReason = params.stopReason
    this.runActive = false

    const winningProposal = this.store.getProposal(params.proposalId)
    const winnerAgentId = winningProposal?.agentId ?? null

    if (winnerAgentId !== null) {
      const winner = this.store.getAgent(winnerAgentId)
      if (winner !== null && !TERMINAL_AGENT_STATUSES.has(winner.status)) {
        const previousStatus = winner.status
        const completed = this.store.transitionAgentStatus(winner.id, 'completed')
        this.emit({
          type: 'agent_status_changed',
          runId: this.runId,
          timestamp: nowIso(this.clock),
          agent: completed,
          previousStatus,
        })
      }
    }

    this.runAbortController.abort(params.stopReason)
    this.semaphore.cancelAllQueued(params.stopReason)
    this.runner.signalStopAll('SIGTERM')
    cancelRemainingNonTerminalAgents({
      runId: this.runId,
      store: this.store,
      excludeAgentId: winnerAgentId,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
    })
    this.store.setRunWinnerProposal(this.runId, params.proposalId)
    this.store.updateRunStatus(this.runId, 'completed')
    this.resolveRunLoop?.()
  }

  private async finalizeOnCapOrExhaustion(reason: string): Promise<void> {
    if (this.finished || this.finishOutcome !== null || this.runId === null) {
      return
    }
    const run = this.store.getRun(this.runId)
    if (run === null) {
      return
    }

    if (run.verifyMode === 'numeric') {
      const best =
        run.winnerProposalId !== null
          ? this.store.getProposal(run.winnerProposalId)
          : this.store.getBestVerifiedProposal(run.id, run.verifyDirection ?? 'max')
      if (best !== null) {
        await this.triggerImmediateResolution({
          proposalId: best.id,
          outcome: 'best_of_sprawl',
          stopReason: `${reason} — promoting best-of-sprawl proposal ${best.id} (score: ${String(best.verifierScore ?? 'n/a')})`,
        })
        return
      }
    }

    const totalAgents = this.store.countAgents(run.id, { role: 'worker' })
    const outcome: OrchestratorOutcome =
      totalAgents >= run.maxAgents || reason.includes('--max-') ? 'caps_exhausted' : 'unsolved'

    this.finishOutcome = outcome
    this.finishStopReason = reason
    this.runActive = false
    this.runAbortController.abort(reason)
    this.semaphore.cancelAllQueued(reason)
    this.runner.signalStopAll('SIGTERM')
    cancelRemainingNonTerminalAgents({
      runId: run.id,
      store: this.store,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: (event) => this.emit(event),
    })
    this.store.updateRunStatus(run.id, 'failed')
    this.resolveRunLoop?.()
  }

  private async completeAndTeardown(runId: string): Promise<OrchestratorRunResult> {
    this.finished = true
    this.runActive = false
    this.stopWatchdogTimer()
    this.semaphore.cancelAllQueued('shutdown')

    await this.runner.stopAll('SIGTERM')
    await this.evaluator.waitForAll()
    await Promise.allSettled([...this.activeTasks, ...this.activeExpansions])
    await this.mcpServer?.close().catch(() => {})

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

  private async terminateAndCleanupPrunedAgents(
    agentIds: readonly string[],
    reason: string,
  ): Promise<void> {
    for (const id of agentIds) {
      this.semaphore.cancelQueued(id, reason)
      this.scheduledAgents.delete(id)
      this.pendingWakeAgents.delete(id)
      this.router.clearAgent(id)
    }
    await Promise.allSettled(agentIds.map((id) => this.runner.stopAgent(id, 'SIGTERM')))
    const winnerProposalId =
      this.winningProposalId ??
      (this.runId ? this.store.getRun(this.runId)?.winnerProposalId : null)
    const winnerAgentId = winnerProposalId
      ? this.store.getProposal(winnerProposalId)?.agentId
      : null
    for (const id of agentIds) {
      if (id !== winnerAgentId) {
        await this.workspaceManager.removeAgentWorkspace(id).catch(() => {})
      }
    }
  }

  private requireActiveRunId(): string {
    if (this.runId === null) {
      throw new OrchestratorError('INVALID_STATE', 'SwarmOrchestrator has not been started yet')
    }
    return this.runId
  }

  private emitCapReached(cap: CapKind, detail: string): void {
    if (this.runId === null) {
      return
    }
    this.store.appendEvent({
      runId: this.runId,
      agentId: null,
      kind: 'cap_reached',
      payload: { cap, detail },
    })
    this.emit({
      type: 'cap_reached',
      runId: this.runId,
      timestamp: nowIso(this.clock),
      cap,
      detail,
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
