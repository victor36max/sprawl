import {
  formatErrorMessage,
  type AgentSessionHandle,
  type AgentTurnEvent,
  type CliDriver,
  type HarnessKind,
  type HarnessProfile,
} from '@/adapters/driver'
import { summarizeErrorMessage } from '@/adapters/error-summary'
import type { ResolvedRunConfig } from '@/config/loader'
import {
  captureLeadTurnBaselines,
  CompletedSessionTimerRegistry,
  createAgentTurnAccumulator,
  enqueueAgentEventLog,
  finalizeCleanSessionExit,
  finalizeNonZeroSessionExit,
  finalizeTurnStallState,
  finalizeZeroTokenProviderError,
  handleAgentStreamOutputEvent,
  isZeroTokenProviderTurnError,
  normalizeAgentUsageEvent,
  persistAgentFailure,
  prepareFreshAgentStartOptions,
  resetAgentTurnAccumulator,
  resolveTurnBoundaryDecision,
  transitionAgentSleepingForIdle,
  transitionPostTurnToSleep,
  type AgentTurnAccumulator,
} from '@/orchestrator/agent-launch'
import { postLeadConversationalReply } from '@/orchestrator/conversation'
import type { ProfileHealthTracker } from '@/orchestrator/profile-health'
import type { MessageRouter } from '@/orchestrator/router'
import type { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import {
  DEFAULT_AGENT_STOP_GRACE_MS,
  DEFAULT_COMPLETED_SELF_STOP_GRACE_MS,
  resolveProfileForAgent,
  type OrchestratorEvent,
} from '@/orchestrator/types'
import type { SwarmWatchdog, WatchdogStallDecision } from '@/orchestrator/watchdog'
import {
  LEAD_COORDINATOR_AGENT_ID,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type AgentRecord,
  type Clock,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'

export interface LiveSessionEntry {
  readonly agentId: string
  readonly handle: AgentSessionHandle
  readonly profile: HarnessProfile
  holdsSlot: boolean
  waking: boolean
  stopRequested: boolean
  interruptInFlight: boolean
  interruptEpoch: number
  activeTurnEpoch: number
  needsPostInterruptAbort: boolean
  exited: boolean
  lastError: string | null
  readonly turnState: AgentTurnAccumulator
  readonly done: Promise<void>
}

export interface AgentRunnerCallbacks {
  readonly emit: (event: OrchestratorEvent) => void
  readonly getMcpEndpointUrl: (agentId: string) => string
  readonly isRunActive: () => boolean
  readonly isAgentExpanding?: (agentId: string) => boolean
  readonly onReconcileStore: () => Promise<void>
  readonly onCheckRunCaps: () => Promise<boolean>
  readonly onStallDetected: (decision: WatchdogStallDecision) => Promise<void>
  readonly onAgentFailed: (agent: AgentRecord, detail: string) => Promise<void>
  readonly onAgentSlept: (agent: AgentRecord) => void
  readonly onTurnStarted?: (agentId: string) => void
  readonly onWakeIfAllChildrenTerminal?: (agent: AgentRecord) => boolean
  readonly onSessionExited: (agentId: string) => void
  readonly onScheduleWake: (agentId: string, reason: string, priority: number) => void
}

export interface AgentRunnerOptions {
  readonly runId: string
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly drivers: ReadonlyMap<HarnessKind, CliDriver>
  readonly config: ResolvedRunConfig
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly profileHealth?: ProfileHealthTracker
  readonly consecutiveZeroTokenErrorLimit?: number
  readonly callbacks: AgentRunnerCallbacks
  readonly ctlBinDir?: string
  readonly extraEnv?: Readonly<Record<string, string>>
  readonly stopGraceMs?: number
  readonly completedSelfStopGraceMs?: number
  readonly clock?: Clock
}

/**
 * Manages live `AgentSessionHandle` lifecycles, normalized JSONL log persistence,
 * turn-boundary push delivery via `sendTurn()`, warm wakeups, and clean teardown.
 */
interface StartingSessionEntry {
  stopRequested: boolean
  readonly done: Promise<void>
}

export class AgentRunner {
  private readonly runId: string
  private readonly store: SprawlStore
  private readonly workspaceManager: WorkspaceManager
  private readonly drivers: ReadonlyMap<HarnessKind, CliDriver>
  private readonly config: ResolvedRunConfig
  private readonly semaphore: ConcurrencySemaphore
  private readonly router: MessageRouter
  private readonly watchdog: SwarmWatchdog
  private readonly profileHealth: ProfileHealthTracker | undefined
  private readonly consecutiveZeroTokenErrorLimit: number
  private readonly callbacks: AgentRunnerCallbacks
  private readonly ctlBinDir: string | undefined
  private readonly extraEnv: Readonly<Record<string, string>> | undefined
  private readonly stopGraceMs: number
  private readonly completedSelfStopGraceMs: number
  private readonly clock: Clock | undefined

  private readonly liveSessions = new Map<string, LiveSessionEntry>()
  private readonly startingSessions = new Map<string, StartingSessionEntry>()
  private readonly pendingStarts = new Set<string>()
  private readonly trackedSessions = new Set<LiveSessionEntry>()
  private readonly reconcilingEntries = new Set<LiveSessionEntry>()
  private readonly completedSessionTimers = new CompletedSessionTimerRegistry<LiveSessionEntry>()
  private readonly logWrites = new Map<string, Promise<void>>()
  private readonly consecutiveZeroTokenErrors = new Map<string, number>()

  constructor(options: AgentRunnerOptions) {
    this.runId = options.runId
    this.store = options.store
    this.workspaceManager = options.workspaceManager
    this.drivers = options.drivers
    this.config = options.config
    this.semaphore = options.semaphore
    this.router = options.router
    this.watchdog = options.watchdog
    this.profileHealth = options.profileHealth
    this.consecutiveZeroTokenErrorLimit = Math.max(1, options.consecutiveZeroTokenErrorLimit ?? 2)
    this.callbacks = options.callbacks
    this.ctlBinDir = options.ctlBinDir
    this.extraEnv = options.extraEnv
    this.stopGraceMs = options.stopGraceMs ?? DEFAULT_AGENT_STOP_GRACE_MS
    this.completedSelfStopGraceMs = Math.max(
      1,
      options.completedSelfStopGraceMs ?? DEFAULT_COMPLETED_SELF_STOP_GRACE_MS,
    )
    this.clock = options.clock
  }

  hasLiveSession(agentId: string): boolean {
    const entry = this.liveSessions.get(agentId)
    return entry !== undefined && !entry.exited
  }

  getLiveSession(agentId: string): LiveSessionEntry | undefined {
    return this.liveSessions.get(agentId)
  }

  activeSessionCount(): number {
    return this.liveSessions.size
  }

  /**
   * Attempts native live mid-turn steering on `agentId`'s running driver handle.
   * Returns `true` when delivered live mid-turn (e.g. `pi` RPC `steer`), `false` when
   * unsupported or not currently mid-turn so caller falls back to next-turn queueing.
   */
  async steerAgent(agentId: string, message: string): Promise<boolean> {
    const entry = this.liveSessions.get(agentId)
    if (
      entry === undefined ||
      entry.exited ||
      entry.stopRequested ||
      entry.interruptInFlight ||
      entry.handle.supportsLiveSteer === false ||
      typeof entry.handle.steer !== 'function'
    ) {
      return false
    }
    try {
      const delivered = await entry.handle.steer(message)
      if (delivered) {
        this.watchdog.recordActivity(agentId)
      }
      return delivered
    } catch {
      return false
    }
  }

  /**
   * Cleanly aborts `agentId`'s currently executing turn while preserving persisted session
   * state (`sessionId` / warm RPC process) so the next wake resumes seamlessly.
   */
  async interruptAgent(agentId: string): Promise<void> {
    this.clearCompletedSessionTimer(agentId)
    const starting = this.startingSessions.get(agentId)
    if (starting !== undefined) {
      starting.stopRequested = true
      await starting.done.catch(() => {})
    }
    const entry = this.liveSessions.get(agentId)
    if (entry === undefined) {
      this.router.markTurnEnded(agentId)
      this.semaphore.release(agentId)
      return
    }
    if (entry.exited || entry.stopRequested) {
      await entry.done.catch(() => {})
      this.router.markTurnEnded(agentId)
      this.releaseSessionSlot(entry)
      return
    }

    entry.interruptEpoch += 1
    entry.interruptInFlight = true
    entry.needsPostInterruptAbort = false
    resetAgentTurnAccumulator(entry.turnState, this.captureTurnBaselines(agentId))

    try {
      if (typeof entry.handle.interrupt === 'function') {
        await entry.handle.interrupt().catch(() => {})
        while (entry.needsPostInterruptAbort && !entry.stopRequested && !entry.exited) {
          entry.needsPostInterruptAbort = false
          await entry.handle.interrupt().catch(() => {})
        }
        if (entry.handle.sessionId !== undefined && entry.handle.sessionId.length > 0) {
          this.store.updateAgentSession(agentId, entry.handle.sessionId)
        }
      } else {
        if (entry.handle.sessionId !== undefined && entry.handle.sessionId.length > 0) {
          this.store.updateAgentSession(agentId, entry.handle.sessionId)
        }
        entry.stopRequested = true
        await entry.handle.stop('SIGTERM').catch(() => {})
        if (!this.reconcilingEntries.has(entry)) {
          await entry.done.catch(() => {})
        }
      }
    } finally {
      entry.interruptInFlight = false
      entry.needsPostInterruptAbort = false
      resetAgentTurnAccumulator(entry.turnState, this.captureTurnBaselines(agentId))
      this.router.markTurnEnded(agentId)
      this.releaseSessionSlot(entry)
    }
  }

  private isTurnSupersededByInterrupt(entry: LiveSessionEntry, epoch: number): boolean {
    return entry.interruptInFlight || entry.interruptEpoch !== epoch
  }

  private async abortSupersededSendTurn(entry: LiveSessionEntry): Promise<void> {
    if (entry.activeTurnEpoch === entry.interruptEpoch) {
      // A newer turn at the post-interrupt epoch already owns the session and slot.
      return
    }
    if (entry.interruptInFlight) {
      entry.needsPostInterruptAbort = true
      return
    }
    if (typeof entry.handle.interrupt === 'function' && !entry.stopRequested && !entry.exited) {
      entry.interruptInFlight = true
      try {
        await entry.handle.interrupt().catch(() => {})
      } finally {
        entry.interruptInFlight = false
      }
    }
    if (entry.activeTurnEpoch !== entry.interruptEpoch) {
      resetAgentTurnAccumulator(entry.turnState, this.captureTurnBaselines(entry.agentId))
      this.router.markTurnEnded(entry.agentId)
      this.releaseSessionSlot(entry)
    }
  }

  private captureTurnBaselines(agentId: string): {
    readonly proposalsBeforeTurn: number
    readonly lastRootMessageIdBeforeTurn: number
  } {
    return captureLeadTurnBaselines(this.store, this.runId, agentId)
  }

  /**
   * Executes or wakes `agentId`, taking ownership of the caller's acquired semaphore slot.
   *
   * - If a warm live session exists, delivers the unread digest via `handle.sendTurn()`.
   * - Otherwise, starts/resumes the driver via `driver.start()` and launches the event consumer.
   * - Returns `true` if a turn is now actively running (the session event consumer will release
   *   the slot on sleep/exit/failure).
   * - Returns `false` if no turn was started; releases the acquired slot before emitting any
   *   status change so synchronous listeners cannot have a newly acquired slot clobbered.
   */
  async startOrWakeAgent(
    agentId: string,
    options: { readonly resumed: boolean; readonly isWake: boolean },
  ): Promise<boolean> {
    this.pendingStarts.add(agentId)
    try {
      for (;;) {
        const existing = this.liveSessions.get(agentId)
        if (existing === undefined || (!existing.exited && !existing.stopRequested)) {
          break
        }
        await existing.done.catch(() => {})
      }
    } finally {
      this.pendingStarts.delete(agentId)
    }

    const run = this.store.getRun(this.runId)
    const agent = this.store.getAgent(agentId)
    if (
      run === null ||
      agent === null ||
      TERMINAL_AGENT_STATUSES.has(agent.status) ||
      !this.callbacks.isRunActive() ||
      this.callbacks.isAgentExpanding?.(agentId) === true
    ) {
      if (this.semaphore.hasActive(agentId)) {
        this.semaphore.release(agentId)
      }
      return false
    }

    // If an exiting session released this agent's slot while we awaited existing.done,
    // re-acquire non-blockingly so we never violate --max-concurrent.
    if (!this.semaphore.hasActive(agentId) && !this.semaphore.tryAcquire(agentId)) {
      if (this.router.hasPendingWork(agentId)) {
        this.callbacks.onScheduleWake(agentId, 'slot_reacquire_after_exit', 8)
      }
      return false
    }

    const existing = this.liveSessions.get(agentId)
    if (existing !== undefined && !existing.exited && !existing.stopRequested) {
      return this.wakeWarmSession(agent, existing)
    }

    return this.startFreshSession(run, agent, options)
  }

  /**
   * Stops a specific agent's live session (if any) cleanly via `SIGTERM` → grace → `SIGKILL`
   * and waits for its consumer loop and log flushes to finish.
   */
  async stopAgent(agentId: string, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
    this.clearCompletedSessionTimer(agentId)
    const starting = this.startingSessions.get(agentId)
    if (starting !== undefined) {
      starting.stopRequested = true
      await starting.done.catch(() => {})
    }
    const entry = this.liveSessions.get(agentId)
    if (entry === undefined) {
      this.semaphore.release(agentId)
      return
    }
    entry.stopRequested = true
    await entry.handle.stop(signal).catch(() => {})
    // Avoid self-deadlock on re-entrant stopAgent() from this entry's onReconcileStore().
    if (this.reconcilingEntries.has(entry)) {
      return
    }
    await entry.done.catch(() => {})
    this.releaseSessionSlot(entry)
  }

  scheduleCompletedSessionTeardown(agentId: string): void {
    const entry = this.liveSessions.get(agentId)
    if (entry === undefined || entry.exited || entry.stopRequested) {
      return
    }
    this.completedSessionTimers.schedule({
      agentId,
      entry,
      graceMs: this.completedSelfStopGraceMs,
      isCurrent: () => this.liveSessions.get(agentId) === entry,
      isTerminal: () => {
        const freshAgent = this.store.getAgent(agentId)
        return freshAgent === null || TERMINAL_AGENT_STATUSES.has(freshAgent.status)
      },
      onExpire: () => {
        void this.stopAgent(agentId, 'SIGTERM').catch(() => {})
      },
    })
  }

  reconcileCompletedLiveSessions(): void {
    for (const [agentId, entry] of this.liveSessions) {
      if (entry.exited || entry.stopRequested) {
        continue
      }
      const agent = this.store.getAgent(agentId)
      if (agent !== null && agent.status === 'completed') {
        this.scheduleCompletedSessionTeardown(agentId)
      }
    }
  }

  private clearCompletedSessionTimer(agentId: string, entry?: LiveSessionEntry): void {
    this.completedSessionTimers.clear(agentId, entry)
  }

  private releaseSessionSlot(entry: LiveSessionEntry): void {
    if (!entry.holdsSlot) {
      return
    }
    entry.holdsSlot = false
    this.semaphore.release(entry.agentId)
  }

  /**
   * Signals all live agent sessions to stop without awaiting their consumer loops.
   * Safe to invoke from inside an active session callback without self-deadlock;
   * top-level teardown still awaits `stopAll()` to guarantee zero leaked processes.
   */
  signalStopAll(signal: NodeJS.Signals = 'SIGTERM'): void {
    this.completedSessionTimers.clearAll()
    for (const starting of this.startingSessions.values()) {
      starting.stopRequested = true
    }
    for (const entry of this.trackedSessions) {
      entry.stopRequested = true
      void entry.handle.stop(signal).catch(() => {})
    }
  }

  /**
   * Stops all live agent sessions cleanly and waits for every consumer loop and JSONL log flush.
   */
  async stopAll(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
    this.completedSessionTimers.clearAll()
    for (const starting of this.startingSessions.values()) {
      starting.stopRequested = true
    }
    const entries = [...this.trackedSessions]
    for (const entry of entries) {
      entry.stopRequested = true
    }
    await Promise.allSettled(entries.map((entry) => entry.handle.stop(signal)))
    await Promise.allSettled([
      ...entries.map((entry) => entry.done),
      ...[...this.startingSessions.values()].map((starting) => starting.done),
    ])
    const remaining = [...this.trackedSessions]
    if (remaining.length > 0) {
      for (const entry of remaining) {
        entry.stopRequested = true
      }
      await Promise.allSettled(remaining.map((entry) => entry.handle.stop(signal)))
      await Promise.allSettled(remaining.map((entry) => entry.done))
    }
    await Promise.allSettled(this.logWrites.values())
    this.completedSessionTimers.clearAll()
    this.startingSessions.clear()
    this.liveSessions.clear()
    this.trackedSessions.clear()
    this.logWrites.clear()
    this.consecutiveZeroTokenErrors.clear()
  }

  private async wakeWarmSession(agent: AgentRecord, entry: LiveSessionEntry): Promise<boolean> {
    if (entry.exited || entry.stopRequested) {
      const freshRun = this.store.getRun(this.runId)
      const freshAgent = this.store.getAgent(agent.id)
      if (
        entry.stopRequested ||
        freshRun === null ||
        freshAgent === null ||
        TERMINAL_AGENT_STATUSES.has(freshAgent.status) ||
        !this.callbacks.isRunActive() ||
        this.callbacks.isAgentExpanding?.(agent.id) === true ||
        !this.semaphore.hasActive(agent.id)
      ) {
        if (this.semaphore.hasActive(agent.id)) {
          this.semaphore.release(agent.id)
        }
        return false
      }
      return this.startFreshSession(freshRun, freshAgent, { resumed: true, isWake: true })
    }

    if (entry.interruptInFlight) {
      this.sleepWithoutWork(agent)
      return false
    }

    const wakeEpoch = entry.interruptEpoch
    const decision = this.router.drainWakeDigest(agent.id)
    if (decision.action === 'sleep') {
      // Nothing unread or pending after all; release slot BEFORE emitting status change so
      // synchronous listeners waking this agent preserve --max-concurrent and slot ownership.
      this.sleepWithoutWork(agent)
      return false
    }

    const previousStatus = agent.status
    const runningAgent =
      agent.status === 'running' ? agent : this.store.transitionAgentStatus(agent.id, 'running')
    this.watchdog.recordActivity(agent.id)
    if (previousStatus !== 'running') {
      this.emitStatusChange(runningAgent, previousStatus)
    }

    this.router.markTurnStarted(agent.id)
    resetAgentTurnAccumulator(entry.turnState, this.captureTurnBaselines(agent.id))
    entry.activeTurnEpoch = wakeEpoch
    entry.waking = true
    entry.holdsSlot = true

    try {
      await entry.handle.sendTurn(decision.message)
      entry.waking = false
      if (this.isTurnSupersededByInterrupt(entry, wakeEpoch)) {
        await this.abortSupersededSendTurn(entry)
        return false
      }
      if (entry.stopRequested || (entry.exited && entry.holdsSlot)) {
        // Warm session was stopped or exited concurrently while sendTurn() resolved;
        // clean up and only restart if still running, not stopped, and not expanding.
        return this.recoverFromDeadWarmSession(agent.id, entry, decision.message)
      }
      return true
    } catch {
      entry.waking = false
      if (this.isTurnSupersededByInterrupt(entry, wakeEpoch)) {
        if (entry.activeTurnEpoch !== entry.interruptEpoch) {
          this.router.markTurnEnded(agent.id)
          this.releaseSessionSlot(entry)
        }
        return false
      }
      // Warm session died or was stopped while waking; reclaim/release slot safely
      // and only restart via a fresh resumed session when the agent was not stopped/expanding.
      return this.recoverFromDeadWarmSession(agent.id, entry, decision.message)
    }
  }

  private async recoverFromDeadWarmSession(
    agentId: string,
    entry: LiveSessionEntry,
    message: string,
  ): Promise<boolean> {
    const wasStopRequested = entry.stopRequested
    let ownsSlot = entry.holdsSlot
    entry.waking = false
    this.router.markTurnEnded(agentId)
    if (wasStopRequested) {
      this.releaseSessionSlot(entry)
      ownsSlot = false
    } else {
      entry.holdsSlot = false
    }
    const agentBeforeStop = this.store.getAgent(agentId)
    if (agentBeforeStop !== null && !TERMINAL_AGENT_STATUSES.has(agentBeforeStop.status)) {
      this.router.requeueTurnMessage(agentId, message)
    }
    entry.stopRequested = true
    await entry.handle.stop('SIGTERM').catch(() => {})
    await entry.done.catch(() => {})
    if (this.liveSessions.get(agentId) === entry) {
      this.liveSessions.delete(agentId)
    }

    const freshRun = this.store.getRun(this.runId)
    const freshAgent = this.store.getAgent(agentId)
    if (
      wasStopRequested ||
      freshRun === null ||
      freshAgent === null ||
      freshAgent.status !== 'running' ||
      !this.callbacks.isRunActive() ||
      this.callbacks.isAgentExpanding?.(agentId) === true ||
      !this.semaphore.hasActive(agentId)
    ) {
      if (ownsSlot && this.semaphore.hasActive(agentId)) {
        this.semaphore.release(agentId)
      }
      return false
    }
    return this.startFreshSession(freshRun, freshAgent, { resumed: true, isWake: true })
  }

  private async startFreshSession(
    run: RunRecord,
    agent: AgentRecord,
    options: { readonly resumed: boolean; readonly isWake: boolean },
  ): Promise<boolean> {
    const profile = resolveProfileForAgent(agent, this.config)
    const driver = this.drivers.get(profile.harness)
    if (driver === undefined) {
      const message = `No CLI driver registered for harness "${profile.harness}" (agent ${agent.id})`
      this.semaphore.release(agent.id)
      await this.failAgent(agent, message)
      return false
    }

    const prepared = prepareFreshAgentStartOptions({
      runId: this.runId,
      store: this.store,
      workspaceManager: this.workspaceManager,
      config: this.config,
      router: this.router,
      run,
      agent,
      resumed: options.resumed,
      isWake: options.isWake,
      mcpEndpointUrl: this.callbacks.getMcpEndpointUrl(agent.id),
      stopGraceMs: this.stopGraceMs,
      ...(this.ctlBinDir !== undefined ? { ctlBinDir: this.ctlBinDir } : {}),
      ...(this.extraEnv !== undefined ? { extraEnv: this.extraEnv } : {}),
    })
    if (prepared.kind === 'no_pending_work') {
      this.sleepWithoutWork(agent)
      return false
    }
    const { startOptions } = prepared

    const previousStatus = agent.status
    this.watchdog.registerAgent(agent.id)
    const runningAgent =
      agent.status === 'running' ? agent : this.store.transitionAgentStatus(agent.id, 'running')
    this.watchdog.recordActivity(agent.id)
    if (previousStatus !== 'running') {
      this.emitStatusChange(runningAgent, previousStatus)
    }

    this.router.markTurnStarted(agent.id)

    let resolveStartDone!: () => void
    const startDone = new Promise<void>((resolve) => {
      resolveStartDone = resolve
    })
    const startingState: StartingSessionEntry = {
      stopRequested: false,
      done: startDone,
    }
    this.startingSessions.set(agent.id, startingState)

    let entry: LiveSessionEntry
    let resolveDone!: () => void
    try {
      let handle: AgentSessionHandle
      try {
        handle = await driver.start(startOptions, profile)
      } catch (error) {
        this.router.markTurnEnded(agent.id)
        if (this.semaphore.hasActive(agent.id)) {
          this.semaphore.release(agent.id)
        }
        if (
          !startingState.stopRequested &&
          this.callbacks.isRunActive() &&
          this.callbacks.isAgentExpanding?.(agent.id) !== true
        ) {
          const detail = summarizeErrorMessage(
            `Failed to start driver "${profile.harness}" for agent "${agent.id}": ${formatErrorMessage(error)}`,
          )
          this.profileHealth?.recordProviderFailure(profile.name, {
            fatal: true,
            reason: detail,
          })
          await this.failAgent(runningAgent, detail)
        }
        return false
      }

      // If the run ended, agent was pruned/stopped/slept, or branch expansion started
      // while driver.start() was awaiting, stop immediately and preserve slot invariants.
      const postStartAgent = this.store.getAgent(agent.id)
      if (
        startingState.stopRequested ||
        postStartAgent === null ||
        postStartAgent.status !== 'running' ||
        !this.callbacks.isRunActive() ||
        this.callbacks.isAgentExpanding?.(agent.id) === true
      ) {
        await handle.stop('SIGTERM').catch(() => {})
        this.router.markTurnEnded(agent.id)
        if (this.semaphore.hasActive(agent.id)) {
          this.semaphore.release(agent.id)
        }
        return false
      }

      if (handle.sessionId !== undefined && handle.sessionId.length > 0) {
        this.store.updateAgentSession(agent.id, handle.sessionId)
      }

      const done = new Promise<void>((resolve) => {
        resolveDone = resolve
      })

      entry = {
        agentId: agent.id,
        handle,
        profile,
        holdsSlot: true,
        waking: false,
        stopRequested: false,
        interruptInFlight: false,
        interruptEpoch: 0,
        activeTurnEpoch: 0,
        needsPostInterruptAbort: false,
        exited: false,
        lastError: null,
        turnState: createAgentTurnAccumulator(),
        done,
      }
      resetAgentTurnAccumulator(entry.turnState, this.captureTurnBaselines(agent.id))
      this.liveSessions.set(agent.id, entry)
      this.trackedSessions.add(entry)
    } finally {
      if (this.startingSessions.get(agent.id) === startingState) {
        this.startingSessions.delete(agent.id)
      }
      resolveStartDone()
    }

    void this.consumeSessionEvents(entry).finally(async () => {
      entry.exited = true
      this.clearCompletedSessionTimer(agent.id, entry)
      await entry.handle.stop('SIGTERM').catch(() => {})
      const isCurrentEntry = this.liveSessions.get(agent.id) === entry
      if (isCurrentEntry) {
        this.liveSessions.delete(agent.id)
      }
      if (!entry.waking) {
        if (isCurrentEntry) {
          this.router.markTurnEnded(agent.id)
        }
        this.releaseSessionSlot(entry)
      }
      this.trackedSessions.delete(entry)
      resolveDone()
      this.callbacks.onSessionExited(agent.id)
    })

    return true
  }

  private async consumeSessionEvents(entry: LiveSessionEntry): Promise<void> {
    const { agentId, handle, turnState } = entry
    let sawExitEvent = false
    let exitedDuringInterrupt = false
    let turnBoundarySendFailed = false
    let exitCode: number | undefined
    let sessionTokensOut = 0
    let currentTurnNumber = (this.store.getAgent(agentId)?.turnCount ?? 0) + 1
    const isInterruptedExit = (): boolean =>
      entry.interruptInFlight ||
      exitedDuringInterrupt ||
      entry.interruptEpoch !== entry.activeTurnEpoch

    try {
      for await (const event of handle.events()) {
        this.enqueueEventLog(agentId, event)

        if (event.type === 'session') {
          if (event.sessionId !== undefined && event.sessionId.length > 0) {
            this.store.updateAgentSession(agentId, event.sessionId)
          }
          continue
        }

        if (event.type === 'exit') {
          sawExitEvent = true
          exitCode = event.exitCode
          exitedDuringInterrupt = entry.interruptInFlight
          break
        }

        if (entry.interruptInFlight) {
          continue
        }

        if (
          handleAgentStreamOutputEvent({
            runId: this.runId,
            agentId,
            event,
            turnState,
            currentTurnNumber,
            ...(this.clock !== undefined ? { clock: this.clock } : {}),
            setLastError: (detail) => {
              entry.lastError = detail
            },
            recordActivity: () => this.recordLiveStreamActivity(entry),
            emit: this.callbacks.emit,
          })
        ) {
          continue
        }

        if (event.type === 'usage') {
          const { tokensIn, tokensOut, costUsd } = normalizeAgentUsageEvent(event)
          turnState.tokensOut += tokensOut
          sessionTokensOut += tokensOut
          if (tokensIn > 0 || tokensOut > 0 || costUsd > 0) {
            this.store.recordAgentUsage(agentId, { tokensIn, tokensOut, costUsd })
            const capHit = await this.callbacks.onCheckRunCaps()
            if (capHit) {
              return
            }
          }
          continue
        }

        if (event.type === 'turn_complete') {
          const turnEpoch = entry.interruptEpoch
          if (!this.router.isInTurn(agentId) && !entry.holdsSlot) {
            resetAgentTurnAccumulator(turnState, this.captureTurnBaselines(agentId))
            continue
          }

          const hadErrorForTurn = turnState.hadError
          const hadZeroTokenError = isZeroTokenProviderTurnError(turnState)
          const rawErrForTurn = turnState.rawError
          const sanitizedErrForTurn = turnState.sanitizedError
          const turnReplyText =
            turnState.assistantText.trim().length > 0 ? turnState.assistantText : (event.text ?? '')
          const proposalsBeforeTurn = turnState.proposalsBeforeTurn
          const lastRootMessageIdBeforeTurn = turnState.lastRootMessageIdBeforeTurn
          resetAgentTurnAccumulator(turnState)

          const updated = this.store.recordAgentUsage(agentId, { turns: 1 })
          currentTurnNumber = updated.turnCount + 1
          this.callbacks.emit({
            type: 'agent_turn_completed',
            runId: this.runId,
            timestamp: nowIso(this.clock),
            agentId,
            turnCount: updated.turnCount,
          })

          if (entry.stopRequested || !this.callbacks.isRunActive()) {
            return
          }
          if (this.isTurnSupersededByInterrupt(entry, turnEpoch)) {
            continue
          }

          // Reconcile any out-of-process sprawl-ctl SQLite writes made during the turn.
          await this.reconcileStoreForEntry(entry).catch(() => {})
          if (entry.stopRequested || !this.callbacks.isRunActive()) {
            return
          }
          if (this.isTurnSupersededByInterrupt(entry, turnEpoch)) {
            continue
          }

          const capHit = await this.callbacks.onCheckRunCaps()
          if (capHit || entry.stopRequested || !this.callbacks.isRunActive()) {
            return
          }
          if (this.isTurnSupersededByInterrupt(entry, turnEpoch)) {
            continue
          }

          if (hadZeroTokenError) {
            const fastFailed = await this.handleZeroTokenProviderError({
              entry,
              rawError: rawErrForTurn,
              sanitizedError: sanitizedErrForTurn,
            })
            if (fastFailed) {
              return
            }
            if (this.isTurnSupersededByInterrupt(entry, turnEpoch)) {
              continue
            }
          } else if (!hadErrorForTurn) {
            this.consecutiveZeroTokenErrors.delete(agentId)
            this.profileHealth?.recordSuccess(entry.profile.name)
            if (agentId === LEAD_COORDINATOR_AGENT_ID && turnReplyText.trim().length > 0) {
              const proposalsAfterTurn = this.store.listProposals(this.runId, { agentId }).length
              if (proposalsAfterTurn <= proposalsBeforeTurn) {
                postLeadConversationalReply({
                  runId: this.runId,
                  store: this.store,
                  agent: updated,
                  replyText: turnReplyText,
                  turnNumber: updated.turnCount,
                  lastChannelMessageIdBeforeTurn: lastRootMessageIdBeforeTurn,
                  ...(this.clock !== undefined ? { clock: this.clock } : {}),
                  emit: this.callbacks.emit,
                })
              }
            }
          }

          // Check per-depth turn budget stall before deciding next turn.
          const turnStall = this.watchdog.recordTurnCompleted(agentId)
          if (turnStall !== null) {
            await this.callbacks.onStallDetected(turnStall)
            if (entry.stopRequested || !this.callbacks.isRunActive()) {
              return
            }
            if (this.isTurnSupersededByInterrupt(entry, turnEpoch)) {
              continue
            }
            const stallOutcome = finalizeTurnStallState({
              runId: this.runId,
              store: this.store,
              router: this.router,
              agentId,
              isExpanding: this.callbacks.isAgentExpanding?.(agentId) === true,
              stallAction: turnStall.action,
              releaseSlot: () => this.releaseSessionSlot(entry),
              onAgentSlept: (agent) => this.callbacks.onAgentSlept(agent),
              ...(this.clock !== undefined ? { clock: this.clock } : {}),
              emit: this.callbacks.emit,
            })
            if (stallOutcome === 'return_loop') {
              return
            }
            if (stallOutcome === 'continue_loop') {
              continue
            }
          }

          if (this.isTurnSupersededByInterrupt(entry, turnEpoch)) {
            continue
          }

          const decision = resolveTurnBoundaryDecision({
            agentId,
            router: this.router,
            watchdog: this.watchdog,
          })
          if (decision.action === 'send_turn') {
            entry.activeTurnEpoch = turnEpoch
            this.router.markTurnStarted(agentId)
            resetAgentTurnAccumulator(turnState, this.captureTurnBaselines(agentId))
            this.watchdog.recordActivity(agentId)
            this.callbacks.onTurnStarted?.(agentId)
            try {
              await handle.sendTurn(decision.message)
              if (entry.stopRequested || !this.callbacks.isRunActive()) {
                return
              }
              if (this.isTurnSupersededByInterrupt(entry, turnEpoch)) {
                await this.abortSupersededSendTurn(entry)
              }
              continue
            } catch {
              if (this.isTurnSupersededByInterrupt(entry, turnEpoch)) {
                continue
              }
              // Handle closed right at turn boundary; preserve digest and let the clean-exit
              // path transition running -> sleeping, release the slot, and wake via --resume.
              turnBoundarySendFailed = true
              this.router.markTurnEnded(agentId)
              const fresh = this.store.getAgent(agentId)
              if (fresh !== null && !TERMINAL_AGENT_STATUSES.has(fresh.status)) {
                this.router.requeueTurnMessage(agentId, decision.message)
              }
              break
            }
          }

          const stayedAlive = transitionPostTurnToSleep({
            runId: this.runId,
            store: this.store,
            router: this.router,
            agentId,
            releaseSlot: () => this.releaseSessionSlot(entry),
            onScheduleWake: this.callbacks.onScheduleWake,
            ...(this.callbacks.onWakeIfAllChildrenTerminal !== undefined
              ? { onWakeIfAllChildrenTerminal: this.callbacks.onWakeIfAllChildrenTerminal }
              : {}),
            onAgentSlept: this.callbacks.onAgentSlept,
            ...(this.clock !== undefined ? { clock: this.clock } : {}),
            emit: this.callbacks.emit,
          })
          if (!stayedAlive) {
            return
          }
          continue
        }
      }
    } catch (error) {
      if (!entry.stopRequested && !isInterruptedExit()) {
        entry.lastError = summarizeErrorMessage(formatErrorMessage(error))
        exitCode = exitCode ?? 1
      }
    }

    entry.exited = true

    if (turnBoundarySendFailed) {
      await handle.stop('SIGTERM').catch(() => {})
    }

    if (
      entry.waking ||
      entry.stopRequested ||
      isInterruptedExit() ||
      !this.callbacks.isRunActive()
    ) {
      return
    }

    // Reconcile any final out-of-process sprawl-ctl writes before handling exit semantics.
    await this.reconcileStoreForEntry(entry).catch(() => {})

    if (
      entry.waking ||
      entry.stopRequested ||
      isInterruptedExit() ||
      !this.callbacks.isRunActive() ||
      this.liveSessions.get(agentId) !== entry
    ) {
      return
    }

    const currentAgent = this.store.getAgent(agentId)
    if (currentAgent === null || TERMINAL_AGENT_STATUSES.has(currentAgent.status)) {
      return
    }

    const normalizedExitCode =
      exitCode ?? (sawExitEvent || turnBoundarySendFailed ? 0 : entry.lastError !== null ? 1 : 0)

    if (normalizedExitCode !== 0) {
      await finalizeNonZeroSessionExit({
        entry,
        normalizedExitCode,
        sessionTokensOut,
        profileHealth: this.profileHealth,
        stopHandle: () => handle.stop('SIGTERM').catch(() => {}),
        detachSession: () => this.detachLiveSession(entry),
        markTurnEnded: () => this.router.markTurnEnded(agentId),
        releaseSlot: () => this.releaseSessionSlot(entry),
        isRunActive: this.callbacks.isRunActive,
        failAgent: (detail) => this.failAgent(currentAgent, detail),
      })
      return
    }

    // Handle exit(0) after a zero-token provider error / HTML error payload without turn_complete
    // through the same fast-fail and profile-health tracking path.
    if (isZeroTokenProviderTurnError(turnState)) {
      const fastFailed = await this.handleZeroTokenProviderError({
        entry,
        rawError: turnState.rawError,
        sanitizedError: turnState.sanitizedError,
      })
      if (fastFailed) {
        return
      }
    }

    await finalizeCleanSessionExit({
      runId: this.runId,
      store: this.store,
      router: this.router,
      watchdog: this.watchdog,
      currentAgent,
      pendingStarts: this.pendingStarts,
      detachSession: () => this.detachLiveSession(entry),
      releaseSlot: () => this.releaseSessionSlot(entry),
      onScheduleWake: this.callbacks.onScheduleWake,
      ...(this.callbacks.onWakeIfAllChildrenTerminal !== undefined
        ? { onWakeIfAllChildrenTerminal: this.callbacks.onWakeIfAllChildrenTerminal }
        : {}),
      onStallDetected: this.callbacks.onStallDetected,
      onAgentSlept: this.callbacks.onAgentSlept,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: this.callbacks.emit,
    })
  }

  private async reconcileStoreForEntry(entry: LiveSessionEntry): Promise<void> {
    if (entry.stopRequested || !this.callbacks.isRunActive()) {
      return
    }
    this.reconcilingEntries.add(entry)
    try {
      await this.callbacks.onReconcileStore()
    } finally {
      this.reconcilingEntries.delete(entry)
    }
  }

  private handleZeroTokenProviderError(params: {
    readonly entry: LiveSessionEntry
    readonly rawError: string | null
    readonly sanitizedError: string | null
  }): Promise<boolean> {
    const { entry, rawError, sanitizedError } = params
    return finalizeZeroTokenProviderError({
      agentId: entry.agentId,
      profileName: entry.profile.name,
      consecutiveZeroTokenErrors: this.consecutiveZeroTokenErrors,
      limit: this.consecutiveZeroTokenErrorLimit,
      rawError,
      sanitizedError,
      profileHealth: this.profileHealth,
      markStopRequested: () => {
        entry.stopRequested = true
      },
      stopHandle: () => entry.handle.stop('SIGTERM').catch(() => {}),
      detachSession: () => this.detachLiveSession(entry),
      markTurnEnded: () => this.router.markTurnEnded(entry.agentId),
      releaseSlot: () => this.releaseSessionSlot(entry),
      isRunActive: this.callbacks.isRunActive,
      store: this.store,
      failAgent: (agent, detail) => this.failAgent(agent, detail),
    })
  }

  private async failAgent(agent: AgentRecord, detail: string): Promise<void> {
    this.consecutiveZeroTokenErrors.delete(agent.id)
    const persisted = persistAgentFailure({
      runId: this.runId,
      store: this.store,
      agentId: agent.id,
      detail,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: this.callbacks.emit,
    })
    if (persisted !== null) {
      await this.callbacks.onAgentFailed(persisted.failed, persisted.sanitizedDetail)
    }
  }

  private sleepWithoutWork(agent: AgentRecord): void {
    transitionAgentSleepingForIdle({
      runId: this.runId,
      store: this.store,
      agent,
      releaseSlot: () => this.semaphore.release(agent.id),
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
      emit: this.callbacks.emit,
    })
  }

  private recordLiveStreamActivity(entry: LiveSessionEntry): void {
    if (
      !entry.stopRequested &&
      !entry.exited &&
      entry.holdsSlot &&
      this.callbacks.isRunActive() &&
      this.callbacks.isAgentExpanding?.(entry.agentId) !== true
    ) {
      const current = this.store.getAgent(entry.agentId)
      if (current !== null && current.status === 'sleeping') {
        const running = this.store.transitionAgentStatus(entry.agentId, 'running')
        this.emitStatusChange(running, 'sleeping')
      }
      this.watchdog.recordActivity(entry.agentId)
    }
  }

  private detachLiveSession(entry: LiveSessionEntry): void {
    if (this.liveSessions.get(entry.agentId) === entry) {
      this.liveSessions.delete(entry.agentId)
    }
  }

  private emitStatusChange(agent: AgentRecord, previousStatus: AgentRecord['status']): void {
    this.callbacks.emit({
      type: 'agent_status_changed',
      runId: this.runId,
      timestamp: nowIso(this.clock),
      agent,
      previousStatus,
    })
  }

  private enqueueEventLog(agentId: string, event: AgentTurnEvent): void {
    enqueueAgentEventLog({
      logsDir: this.workspaceManager.directories.logsDir,
      agentId,
      event,
      logWrites: this.logWrites,
      ...(this.clock !== undefined ? { clock: this.clock } : {}),
    })
  }
}
