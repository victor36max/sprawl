import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  formatErrorMessage,
  type AgentSessionHandle,
  type AgentTurnEvent,
  type CliDriver,
  type HarnessKind,
  type HarnessProfile,
} from '@/adapters/driver'
import {
  isFatalProviderError,
  isUnfencedHtmlErrorPayload,
  summarizeErrorMessage,
} from '@/adapters/error-summary'
import {
  normalizeToolCallStreamPayload,
  normalizeToolResultStreamPayload,
} from '@/adapters/tool-summary'
import type { ResolvedRunConfig } from '@/config/loader'
import { prepareFreshAgentStartOptions } from '@/orchestrator/agent-launch'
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
  exited: boolean
  lastError: string | null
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
  private readonly completedSessionTimers = new Map<
    string,
    { readonly entry: LiveSessionEntry; readonly timer: ReturnType<typeof setTimeout> }
  >()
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

  /**
   * Arms a bounded grace teardown timer for a live session whose DB status is already
   * terminal (e.g. a self-completed child whose CLI hangs after `complete_branch` without
   * emitting `turn_complete`/`exit`), ensuring its process and semaphore slot are reclaimed.
   */
  scheduleCompletedSessionTeardown(agentId: string): void {
    const entry = this.liveSessions.get(agentId)
    if (entry === undefined || entry.exited || entry.stopRequested) {
      return
    }
    const existing = this.completedSessionTimers.get(agentId)
    if (existing !== undefined && existing.entry === entry) {
      return
    }
    if (existing !== undefined) {
      clearTimeout(existing.timer)
    }
    const timer = setTimeout(() => {
      const currentTimer = this.completedSessionTimers.get(agentId)
      if (currentTimer?.entry !== entry) {
        return
      }
      this.completedSessionTimers.delete(agentId)
      const currentEntry = this.liveSessions.get(agentId)
      if (currentEntry !== entry || currentEntry.exited || currentEntry.stopRequested) {
        return
      }
      const freshAgent = this.store.getAgent(agentId)
      if (freshAgent !== null && !TERMINAL_AGENT_STATUSES.has(freshAgent.status)) {
        return
      }
      void this.stopAgent(agentId, 'SIGTERM').catch(() => {})
    }, this.completedSelfStopGraceMs)
    timer.unref()
    this.completedSessionTimers.set(agentId, { entry, timer })
  }

  /**
   * Ensures every active live session whose persisted DB status is already `completed`
   * has a bounded teardown timer armed so hung self-completed processes cannot leak slots.
   */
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
    const existing = this.completedSessionTimers.get(agentId)
    if (existing === undefined) {
      return
    }
    if (entry !== undefined && existing.entry !== entry) {
      return
    }
    clearTimeout(existing.timer)
    this.completedSessionTimers.delete(agentId)
  }

  private clearAllCompletedSessionTimers(): void {
    for (const existing of this.completedSessionTimers.values()) {
      clearTimeout(existing.timer)
    }
    this.completedSessionTimers.clear()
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
    this.clearAllCompletedSessionTimers()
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
    this.clearAllCompletedSessionTimers()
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
    this.clearAllCompletedSessionTimers()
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

    const decision = this.router.drainWakeDigest(agent.id)
    if (decision.action === 'sleep') {
      // Nothing unread or pending after all; release slot BEFORE emitting status change so
      // synchronous listeners waking this agent preserve --max-concurrent and slot ownership.
      let updated: AgentRecord | null = null
      let previousStatus: AgentRecord['status'] | null = null
      if (agent.status !== 'sleeping' && !TERMINAL_AGENT_STATUSES.has(agent.status)) {
        previousStatus = agent.status
        updated = this.store.transitionAgentStatus(agent.id, 'sleeping', {
          force: previousStatus === 'queued',
        })
      }
      this.semaphore.release(agent.id)
      if (updated !== null && previousStatus !== null) {
        this.emitStatusChange(updated, previousStatus)
      }
      return false
    }

    const previousStatus = agent.status
    this.watchdog.recordActivity(agent.id)
    if (agent.status !== 'running') {
      const updated = this.store.transitionAgentStatus(agent.id, 'running')
      this.emitStatusChange(updated, previousStatus)
    }

    this.router.markTurnStarted(agent.id)
    entry.waking = true
    entry.holdsSlot = true

    try {
      await entry.handle.sendTurn(decision.message)
      entry.waking = false
      if (entry.stopRequested || (entry.exited && entry.holdsSlot)) {
        // Warm session was stopped or exited concurrently while sendTurn() resolved;
        // clean up and only restart if still running, not stopped, and not expanding.
        return this.recoverFromDeadWarmSession(agent.id, entry, decision.message)
      }
      return true
    } catch {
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
      let updated: AgentRecord | null = null
      let previousStatus: AgentRecord['status'] | null = null
      if (agent.status !== 'sleeping' && !TERMINAL_AGENT_STATUSES.has(agent.status)) {
        previousStatus = agent.status
        updated = this.store.transitionAgentStatus(agent.id, 'sleeping', {
          force: previousStatus === 'queued',
        })
      }
      this.semaphore.release(agent.id)
      if (updated !== null && previousStatus !== null) {
        this.emitStatusChange(updated, previousStatus)
      }
      return false
    }
    const { startOptions } = prepared

    const previousStatus = agent.status
    this.watchdog.registerAgent(agent.id)
    this.watchdog.recordActivity(agent.id)
    const runningAgent =
      agent.status === 'running' ? agent : this.store.transitionAgentStatus(agent.id, 'running')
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
        exited: false,
        lastError: null,
        done,
      }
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
    const { agentId, handle } = entry
    let sawExitEvent = false
    let turnBoundarySendFailed = false
    let exitCode: number | undefined
    let turnHadError = false
    let turnRawError: string | null = null
    let turnSanitizedError: string | null = null
    let turnSawHtmlPayload = false
    let turnSawCodeFence = false
    let turnUsedTools = false
    let turnPrefixText = ''
    let turnTokensOut = 0
    let turnProducedOutput = false
    let sessionTokensOut = 0
    let currentTurnNumber = (this.store.getAgent(agentId)?.turnCount ?? 0) + 1

    try {
      for await (const event of handle.events()) {
        this.enqueueEventLog(agentId, event)

        if (event.type === 'session') {
          if (event.sessionId !== undefined && event.sessionId.length > 0) {
            this.store.updateAgentSession(agentId, event.sessionId)
          }
          continue
        }

        if (event.type === 'text') {
          if (event.text !== undefined && event.text.length > 0) {
            if (turnSawHtmlPayload && turnTokensOut === 0 && !turnUsedTools) {
              const combined: string = `${turnRawError ?? ''}${event.text}`
              const detail = summarizeErrorMessage(combined)
              turnRawError = combined
              turnSanitizedError = detail
              entry.lastError = detail
              continue
            }

            if (event.text.includes('```')) {
              turnSawCodeFence = true
            }

            const htmlCandidate =
              turnPrefixText.length > 0 ? `${turnPrefixText}${event.text}` : event.text
            if (
              turnTokensOut === 0 &&
              !turnUsedTools &&
              !turnSawCodeFence &&
              isUnfencedHtmlErrorPayload(htmlCandidate)
            ) {
              const rawHtml = htmlCandidate
              const detail = summarizeErrorMessage(rawHtml)
              turnSawHtmlPayload = true
              turnProducedOutput = false
              turnPrefixText = ''
              turnHadError = true
              turnRawError = rawHtml
              turnSanitizedError = detail
              entry.lastError = detail
              this.callbacks.emit({
                type: 'agent_output',
                runId: this.runId,
                timestamp: nowIso(this.clock),
                agentId,
                kind: 'error',
                text: detail,
                turnNumber: currentTurnNumber,
              })
              continue
            }

            if (event.text.trim().length > 0) {
              turnProducedOutput = true
              this.watchdog.recordActivity(agentId)
              if (turnTokensOut === 0 && !turnUsedTools && turnPrefixText.length < 160) {
                turnPrefixText += event.text
              }
            }
            this.callbacks.emit({
              type: 'agent_output',
              runId: this.runId,
              timestamp: nowIso(this.clock),
              agentId,
              kind: 'text',
              text: event.text,
              turnNumber: currentTurnNumber,
            })
          }
          continue
        }

        if (event.type === 'tool_call') {
          turnProducedOutput = true
          turnUsedTools = true
          this.watchdog.recordActivity(agentId)
          const normalizedCall = normalizeToolCallStreamPayload({
            ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
            ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
            ...(event.toolArgs !== undefined ? { toolArgs: event.toolArgs } : {}),
            ...(event.text !== undefined ? { fallbackText: event.text } : {}),
          })
          this.callbacks.emit({
            type: 'agent_output',
            runId: this.runId,
            timestamp: nowIso(this.clock),
            agentId,
            kind: 'tool_call',
            ...normalizedCall,
            turnNumber: currentTurnNumber,
          })
          continue
        }

        if (event.type === 'tool_result') {
          turnProducedOutput = true
          turnUsedTools = true
          this.watchdog.recordActivity(agentId)
          const normalizedResult = normalizeToolResultStreamPayload({
            ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
            ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
            ...(event.toolOutput !== undefined ? { toolOutput: event.toolOutput } : {}),
            ...(event.text !== undefined ? { text: event.text } : {}),
            ...(event.isError !== undefined ? { isError: event.isError } : {}),
          })
          this.callbacks.emit({
            type: 'agent_output',
            runId: this.runId,
            timestamp: nowIso(this.clock),
            agentId,
            kind: 'tool_result',
            ...normalizedResult,
            turnNumber: currentTurnNumber,
          })
          continue
        }

        if (event.type === 'usage') {
          const tokensIn =
            event.tokensIn !== undefined && Number.isInteger(event.tokensIn) && event.tokensIn >= 0
              ? event.tokensIn
              : 0
          const tokensOut =
            event.tokensOut !== undefined &&
            Number.isInteger(event.tokensOut) &&
            event.tokensOut >= 0
              ? event.tokensOut
              : 0
          const costUsd =
            event.costUsd !== undefined && Number.isFinite(event.costUsd) && event.costUsd >= 0
              ? event.costUsd
              : 0
          turnTokensOut += tokensOut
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

        if (event.type === 'error') {
          const rawDetail = event.text ?? 'Agent driver emitted an error event'
          const detail = summarizeErrorMessage(rawDetail)
          entry.lastError = detail
          turnHadError = true
          turnRawError = rawDetail
          turnSanitizedError = detail
          this.callbacks.emit({
            type: 'agent_output',
            runId: this.runId,
            timestamp: nowIso(this.clock),
            agentId,
            kind: 'error',
            text: detail,
            turnNumber: currentTurnNumber,
          })
          continue
        }

        if (event.type === 'turn_complete') {
          const hadErrorForTurn = turnHadError
          const hadZeroTokenError =
            turnHadError &&
            turnTokensOut === 0 &&
            (!turnProducedOutput ||
              (!turnUsedTools && turnRawError !== null && isFatalProviderError(turnRawError)))
          const rawErrForTurn = turnRawError
          const sanitizedErrForTurn = turnSanitizedError
          turnHadError = false
          turnRawError = null
          turnSanitizedError = null
          turnSawHtmlPayload = false
          turnSawCodeFence = false
          turnUsedTools = false
          turnPrefixText = ''
          turnTokensOut = 0
          turnProducedOutput = false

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

          // Reconcile any out-of-process sprawl-ctl SQLite writes made during the turn.
          await this.reconcileStoreForEntry(entry).catch(() => {})
          if (entry.stopRequested || !this.callbacks.isRunActive()) {
            return
          }

          const capHit = await this.callbacks.onCheckRunCaps()
          if (capHit || entry.stopRequested || !this.callbacks.isRunActive()) {
            return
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
          } else if (!hadErrorForTurn) {
            this.consecutiveZeroTokenErrors.delete(agentId)
            this.profileHealth?.recordSuccess(entry.profile.name)
          }

          // Check per-depth turn budget stall before deciding next turn.
          const turnStall = this.watchdog.recordTurnCompleted(agentId)
          if (turnStall !== null) {
            await this.callbacks.onStallDetected(turnStall)
            const afterStall = this.store.getAgent(agentId)
            const isExpanding = this.callbacks.isAgentExpanding?.(agentId) === true
            if (
              afterStall === null ||
              TERMINAL_AGENT_STATUSES.has(afterStall.status) ||
              afterStall.status === 'sleeping' ||
              isExpanding ||
              turnStall.action === 'wake_parent'
            ) {
              let latest = afterStall
              let previousStatus: AgentRecord['status'] | null = null
              if (latest !== null && latest.status === 'running') {
                previousStatus = latest.status
                latest = this.store.transitionAgentStatus(agentId, 'sleeping')
              }
              this.router.markTurnEnded(agentId)
              this.releaseSessionSlot(entry)
              if (latest !== null && previousStatus !== null) {
                this.emitStatusChange(latest, previousStatus)
              }
              if (latest?.status === 'sleeping') {
                this.callbacks.onAgentSlept(latest)
              }
              if (latest === null || TERMINAL_AGENT_STATUSES.has(latest.status)) {
                return
              }
              continue
            }
          }

          const decision = this.router.onTurnComplete(agentId)
          if (decision.action === 'send_turn') {
            this.router.markTurnStarted(agentId)
            this.watchdog.recordActivity(agentId)
            try {
              await handle.sendTurn(decision.message)
              continue
            } catch {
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

          // No unread messages (or agent called spawn_children): transition to sleeping and release slot.
          const currentAgent = this.store.getAgent(agentId)
          if (currentAgent !== null && !TERMINAL_AGENT_STATUSES.has(currentAgent.status)) {
            const previousStatus = currentAgent.status
            const sleptAgent =
              previousStatus === 'sleeping'
                ? currentAgent
                : this.store.transitionAgentStatus(agentId, 'sleeping')
            this.releaseSessionSlot(entry)
            if (previousStatus !== 'sleeping') {
              this.emitStatusChange(sleptAgent, previousStatus)
            }
            if (this.router.hasPendingWork(agentId)) {
              this.callbacks.onScheduleWake(agentId, 'unread_after_yield', 8)
            }
            this.callbacks.onAgentSlept(sleptAgent)
          } else {
            this.releaseSessionSlot(entry)
            return
          }
          continue
        }

        if (event.type === 'exit') {
          sawExitEvent = true
          exitCode = event.exitCode
          break
        }
      }
    } catch (error) {
      if (!entry.stopRequested) {
        entry.lastError = summarizeErrorMessage(formatErrorMessage(error))
        exitCode = exitCode ?? 1
      }
    }

    entry.exited = true

    if (turnBoundarySendFailed) {
      await handle.stop('SIGTERM').catch(() => {})
    }

    if (entry.waking || entry.stopRequested || !this.callbacks.isRunActive()) {
      return
    }

    // Reconcile any final out-of-process sprawl-ctl writes before handling exit semantics.
    await this.reconcileStoreForEntry(entry).catch(() => {})

    if (
      entry.waking ||
      entry.stopRequested ||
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
      const detail =
        entry.lastError !== null
          ? summarizeErrorMessage(
              `CLI exited with code ${String(normalizedExitCode)}: ${entry.lastError}`,
            )
          : `CLI exited unexpectedly with code ${String(normalizedExitCode)}`
      if (sessionTokensOut === 0) {
        this.profileHealth?.recordProviderFailure(entry.profile.name, {
          fatal: true,
          reason: detail,
        })
      }
      await handle.stop('SIGTERM').catch(() => {})
      if (this.liveSessions.get(agentId) === entry) {
        this.liveSessions.delete(agentId)
      }
      this.router.markTurnEnded(agentId)
      this.releaseSessionSlot(entry)
      if (!this.callbacks.isRunActive()) {
        return
      }
      await this.failAgent(currentAgent, detail)
      return
    }

    // Handle exit(0) after a zero-token provider error / HTML error payload without turn_complete
    // through the same fast-fail and profile-health tracking path.
    if (
      turnHadError &&
      turnTokensOut === 0 &&
      (!turnProducedOutput ||
        (!turnUsedTools && turnRawError !== null && isFatalProviderError(turnRawError)))
    ) {
      const fastFailed = await this.handleZeroTokenProviderError({
        entry,
        rawError: turnRawError,
        sanitizedError: turnSanitizedError,
      })
      if (fastFailed) {
        return
      }
    }

    // Clean exit (exitCode === 0):
    // First detach live session entry, mark turn ended, transition running -> sleeping, and release
    // slot before emitting status changes or scheduling wakes (so clean exits without a prior
    // turn_complete aren't dropped by router.isInTurn(agentId), synchronous listeners cannot
    // violate maxConcurrent, and .finally cannot clobber a restarted session's inTurn flag).
    const previousStatus = currentAgent.status
    const sleepingAgent =
      previousStatus === 'running'
        ? this.store.transitionAgentStatus(agentId, 'sleeping')
        : currentAgent
    if (this.liveSessions.get(agentId) === entry) {
      this.liveSessions.delete(agentId)
    }
    this.router.markTurnEnded(agentId)
    this.releaseSessionSlot(entry)
    if (previousStatus === 'running') {
      this.emitStatusChange(sleepingAgent, previousStatus)
    }

    // If a fresh start/wake is already waiting on this exiting session's teardown, skip
    // scheduling a duplicate wake or evaluating clean-exit stall semantics.
    if (this.pendingStarts.has(agentId)) {
      return
    }

    // If unread messages or direct prompts arrived before/during exit, wake via fresh resumed session.
    if (this.router.hasPendingWork(agentId)) {
      this.callbacks.onScheduleWake(agentId, 'unread_after_clean_exit', 8)
      return
    }

    // Otherwise check watchdog clean-exit stall semantics.
    const cleanExitStall = this.watchdog.evaluateCleanExit(agentId)
    if (cleanExitStall !== null) {
      await this.callbacks.onStallDetected(cleanExitStall)
      return
    }

    this.callbacks.onAgentSlept(sleepingAgent)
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

  private async handleZeroTokenProviderError(params: {
    readonly entry: LiveSessionEntry
    readonly rawError: string | null
    readonly sanitizedError: string | null
  }): Promise<boolean> {
    const { entry, rawError, sanitizedError } = params
    const { agentId, handle } = entry
    const consecutive = (this.consecutiveZeroTokenErrors.get(agentId) ?? 0) + 1
    this.consecutiveZeroTokenErrors.set(agentId, consecutive)
    const fatal = rawError !== null && isFatalProviderError(rawError)
    const shouldFastFail = fatal || consecutive >= this.consecutiveZeroTokenErrorLimit
    this.profileHealth?.recordProviderFailure(entry.profile.name, {
      fatal: shouldFastFail,
      reason: sanitizedError ?? 'Zero-token provider error',
    })

    if (!shouldFastFail) {
      return false
    }

    const failDetail = fatal
      ? `Provider fatal error (0 tokens): ${sanitizedError ?? 'unknown error'}`
      : `Consecutive zero-token provider errors (${String(consecutive)}): ${sanitizedError ?? 'unknown error'}`
    entry.stopRequested = true
    await handle.stop('SIGTERM').catch(() => {})
    if (this.liveSessions.get(agentId) === entry) {
      this.liveSessions.delete(agentId)
    }
    this.router.markTurnEnded(agentId)
    this.releaseSessionSlot(entry)
    if (!this.callbacks.isRunActive()) {
      return true
    }
    const freshAgent = this.store.getAgent(agentId)
    if (freshAgent !== null && !TERMINAL_AGENT_STATUSES.has(freshAgent.status)) {
      await this.failAgent(freshAgent, failDetail)
    }
    return true
  }

  private async failAgent(agent: AgentRecord, detail: string): Promise<void> {
    const fresh = this.store.getAgent(agent.id)
    if (fresh === null || TERMINAL_AGENT_STATUSES.has(fresh.status)) {
      return
    }
    this.consecutiveZeroTokenErrors.delete(fresh.id)
    const sanitizedDetail = summarizeErrorMessage(detail)
    const previousStatus = fresh.status
    const failed = this.store.transitionAgentStatus(fresh.id, 'failed')
    this.store.appendEvent({
      runId: this.runId,
      agentId: fresh.id,
      kind: 'agent_failed',
      payload: {
        reason: sanitizedDetail,
        previousStatus,
      },
    })
    this.emitStatusChange(failed, previousStatus)
    await this.callbacks.onAgentFailed(failed, sanitizedDetail)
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
    const logPath = join(this.workspaceManager.directories.logsDir, `${agentId}.jsonl`)
    const line = `${JSON.stringify({ timestamp: nowIso(this.clock), ...event })}\n`
    const previous = this.logWrites.get(agentId) ?? Promise.resolve()
    const next = previous
      .then(async () => {
        await mkdir(dirname(logPath), { recursive: true })
        await appendFile(logPath, line, 'utf8')
      })
      .catch(() => {
        // Best-effort log persistence; never crash agent loop on log IO failure.
      })
    this.logWrites.set(agentId, next)
  }
}
