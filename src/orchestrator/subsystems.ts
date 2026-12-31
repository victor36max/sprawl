import type { CliDriver, HarnessKind } from '@/adapters/driver'
import type { ResolvedRunConfig } from '@/config/loader'
import { LocalMcpServer } from '@/mcp/server'
import { SprawlToolService } from '@/mcp/tool-service'
import type {
  BranchCompletedEvent,
  BranchPrunedEvent,
  ChildrenSpawnedEvent,
  MessagePostedEvent,
  SolutionProposedEvent,
} from '@/mcp/types'
import { AgentRunner } from '@/orchestrator/agent-runner'
import {
  allocateChildAgentId,
  buildMcpHarnessPool,
  notifyParentOfSolutionProposal,
  recordMessageWatchdogProgress,
} from '@/orchestrator/controls'
import { ProposalEvaluator } from '@/orchestrator/evaluator'
import { ProfileHealthTracker } from '@/orchestrator/profile-health'
import { MessageRouter } from '@/orchestrator/router'
import { ConcurrencySemaphore } from '@/orchestrator/semaphore'
import type { OrchestratorEvent, SwarmOrchestratorOptions } from '@/orchestrator/types'
import { SwarmWatchdog, type WatchdogStallDecision } from '@/orchestrator/watchdog'
import {
  nowIso,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type Clock,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'
import type { RepoPromotionStrategy } from '@/workspace/types'

export interface OrchestratorSubsystems {
  readonly semaphore: ConcurrencySemaphore
  readonly router: MessageRouter
  readonly watchdog: SwarmWatchdog
  readonly profileHealth: ProfileHealthTracker
  readonly evaluator: ProposalEvaluator
  readonly toolService: SprawlToolService
  readonly mcpServer: LocalMcpServer
  readonly runner: AgentRunner
}

export interface CreateOrchestratorSubsystemsParams {
  readonly run: RunRecord
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly drivers: ReadonlyMap<HarnessKind, CliDriver>
  readonly config: ResolvedRunConfig
  readonly options: SwarmOrchestratorOptions
  readonly signal: AbortSignal
  readonly startedAtMs: number
  readonly nowMs: () => number
  readonly clock?: Clock
  readonly emit: (event: OrchestratorEvent) => void
  readonly isRunActive: () => boolean
  readonly isAgentExpanding: (agentId: string) => boolean
  readonly scheduleAgentWake: (agentId: string, reason: string, priority: number) => void
  readonly requestQuiescenceCheck: () => void
  readonly triggerImmediateResolution: (params: {
    readonly proposalId: string
    readonly outcome: 'solved' | 'accepted'
    readonly stopReason: string
    readonly promotionStrategy?: RepoPromotionStrategy
    readonly outputDir?: string
  }) => Promise<void>
  readonly markStoreEventHandled: (
    kind: string,
    matches: (payload: Readonly<Record<string, unknown>>) => boolean,
  ) => void
  readonly pendingSpawnSourceByParent: Map<string, 'manual' | 'watchdog' | 'human_gate'>
  readonly notifiedAllChildrenDoneParents: Set<string>
  readonly scheduleAgentLaunch: (
    agentId: string,
    options: { readonly resumed: boolean; readonly priority: number },
  ) => void
  readonly terminateAndCleanupPrunedAgents: (
    agentIds: readonly string[],
    reason: string,
  ) => Promise<void>
  readonly stopCompletedAgents: (agentIds: readonly string[], reason: string) => Promise<void>
  readonly clearCompletedSelfAgent: (agentId: string, reason: string) => void
  readonly reconcileOutOfProcessEvents: () => Promise<void>
  readonly checkAndHandleRunCaps: () => Promise<boolean>
  readonly handleWatchdogStall: (decision: WatchdogStallDecision) => Promise<void>
  readonly handleAgentFailed: (agent: AgentRecord, detail: string) => Promise<void>
}

export function createOrchestratorSubsystems(
  params: CreateOrchestratorSubsystemsParams,
): OrchestratorSubsystems {
  const { run, store, workspaceManager, drivers, config, options, clock } = params

  const semaphore = new ConcurrencySemaphore(run.maxConcurrent)
  const router = new MessageRouter({
    store,
    runId: run.id,
    onWakeAgent: (request) => {
      params.scheduleAgentWake(request.agentId, request.reason, request.priority)
    },
  })
  const watchdog = new SwarmWatchdog({
    store,
    runId: run.id,
    ...(options.watchdog !== undefined ? { config: options.watchdog } : {}),
    ...(config.maxTimeMs !== undefined ? { maxTimeMs: config.maxTimeMs } : {}),
    ...(config.maxCost !== undefined ? { maxCostUsd: config.maxCost } : {}),
    startedAtMs: params.startedAtMs,
    nowMs: params.nowMs,
  })
  const profileHealth = ProfileHealthTracker.fromStore(store, run.id)

  const evaluator = new ProposalEvaluator({
    runId: run.id,
    store,
    workspaceManager,
    drivers,
    config,
    semaphore,
    router,
    watchdog,
    profileHealth,
    signal: params.signal,
    autoApproveHumanGate: options.autoApproveHumanGate ?? config.headless,
    ...(options.verifierTimeoutMs !== undefined
      ? { verifierTimeoutMs: options.verifierTimeoutMs }
      : {}),
    ...(options.criticTimeoutMs !== undefined ? { criticTimeoutMs: options.criticTimeoutMs } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(clock !== undefined ? { clock } : {}),
    callbacks: {
      emit: params.emit,
      isRunActive: params.isRunActive,
      onScheduleWake: params.scheduleAgentWake,
      onRequestQuiescenceCheck: params.requestQuiescenceCheck,
      onImmediateWinner: params.triggerImmediateResolution,
    },
  })

  const toolService = new SprawlToolService({
    store,
    harnessPool: buildMcpHarnessPool(config),
    getUnhealthyProfiles: () => profileHealth.getUnhealthyProfiles(),
    childIdFactory: (parent, index) => allocateChildAgentId(store, parent, index),
    callbacks: {
      createChildWorkspace: async (request) => {
        const workspace = await workspaceManager.createChildWorkspace(
          request.parent.id,
          request.childId,
        )
        return workspace.path
      },
      cleanupChildWorkspace: async (request) => {
        await workspaceManager.removeAgentWorkspace(request.childId)
      },
      terminateAgentSubtree: async (agentIds, reason) => {
        params.markStoreEventHandled('branch_pruned', (payload) => {
          const pruned = payload['prunedAgentIds']
          return (
            payload['reason'] === reason &&
            Array.isArray(pruned) &&
            pruned.length === agentIds.length &&
            agentIds.every((id) => pruned.includes(id))
          )
        })
        await params.terminateAndCleanupPrunedAgents(agentIds, reason)
      },
      stopCompletedAgentSubtree: async (agentIds, reason) => {
        params.markStoreEventHandled('branch_completed', (payload) => {
          const completed = payload['completedAgentIds']
          return Array.isArray(completed) && agentIds.every((id) => completed.includes(id))
        })
        await params.stopCompletedAgents(agentIds, reason)
      },
      onMessagePosted: (event: MessagePostedEvent) => {
        params.markStoreEventHandled(
          'message_posted',
          (payload) => payload['messageId'] === event.message.id,
        )
        params.emit({
          type: 'message_posted',
          runId: event.runId,
          timestamp: nowIso(clock),
          message: event.message,
          channelKind: event.channel.kind,
          channelName: event.channel.name,
        })
        recordMessageWatchdogProgress(
          store,
          watchdog,
          event.channel,
          event.agentId,
          event.message.body,
        )
        router.routeMessagePosted({
          channel: event.channel,
          message: event.message,
          senderAgentId: event.agentId,
        })
      },
      onChildrenSpawned: (event: ChildrenSpawnedEvent) => {
        const firstChildId = event.children[0]?.id
        params.markStoreEventHandled(
          'children_spawned',
          (payload) =>
            payload['parentId'] === event.parent.id &&
            Array.isArray(payload['childIds']) &&
            (firstChildId === undefined || payload['childIds'].includes(firstChildId)),
        )
        router.markSpawnedChildrenInTurn(event.parent.id)
        watchdog.recordProgress(event.parent.id)
        params.notifiedAllChildrenDoneParents.delete(event.parent.id)
        const source = params.pendingSpawnSourceByParent.get(event.parent.id) ?? 'agent'
        params.pendingSpawnSourceByParent.delete(event.parent.id)
        params.emit({
          type: 'children_spawned',
          runId: event.runId,
          timestamp: nowIso(clock),
          parentId: event.parent.id,
          scopedChannelId: event.scopedChannel.id,
          children: event.children,
          source,
        })
        for (const child of event.children) {
          params.emit({
            type: 'agent_spawned',
            runId: event.runId,
            timestamp: nowIso(clock),
            agent: child,
          })
          params.scheduleAgentLaunch(child.id, { resumed: false, priority: 0 })
        }
      },
      onBranchPruned: (event: BranchPrunedEvent) => {
        params.markStoreEventHandled(
          'branch_pruned',
          (payload) =>
            payload['targetAgentId'] === event.targetAgentId && payload['reason'] === event.reason,
        )
        if (event.parentAgentId !== null) {
          watchdog.refreshParentWaitClock(event.parentAgentId)
        }
        params.emit({
          type: 'branch_pruned',
          runId: event.runId,
          timestamp: nowIso(clock),
          parentAgentId: event.parentAgentId,
          targetAgentId: event.targetAgentId,
          prunedAgentIds: event.prunedAgents.map((agent) => agent.id),
          reason: event.reason,
        })
        params.requestQuiescenceCheck()
      },
      onBranchCompleted: (event: BranchCompletedEvent) => {
        params.markStoreEventHandled(
          'branch_completed',
          (payload) =>
            payload['targetAgentId'] === event.targetAgentId &&
            payload['callerAgentId'] === event.callerAgentId,
        )
        if (event.callerAgentId === event.targetAgentId) {
          params.clearCompletedSelfAgent(
            event.callerAgentId,
            event.summary ?? `Branch ${event.targetAgentId} completed`,
          )
        }
        const timestamp = nowIso(clock)
        for (const completedAgent of event.completedAgents) {
          params.emit({
            type: 'agent_status_changed',
            runId: event.runId,
            timestamp,
            agent: completedAgent,
            previousStatus: event.previousStatuses[completedAgent.id] ?? 'sleeping',
          })
        }
        params.emit({
          type: 'branch_completed',
          runId: event.runId,
          timestamp,
          callerAgentId: event.callerAgentId,
          parentAgentId: event.parentAgentId,
          targetAgentId: event.targetAgentId,
          completedAgentIds: event.completedAgents.map((agent) => agent.id),
          summary: event.summary,
        })
        if (event.parentAgentId !== null) {
          watchdog.refreshParentWaitClock(event.parentAgentId)
          if (event.parentAgentId !== event.callerAgentId) {
            const parent = store.getAgent(event.parentAgentId)
            if (
              parent !== null &&
              parent.status === 'sleeping' &&
              !params.notifiedAllChildrenDoneParents.has(parent.id)
            ) {
              const children = store.getAgentChildren(parent.id)
              if (
                children.length > 0 &&
                children.every((child) => TERMINAL_AGENT_STATUSES.has(child.status))
              ) {
                params.notifiedAllChildrenDoneParents.add(parent.id)
                const childSummary = children.map((c) => `${c.id}:${c.status}`).join(', ')
                router.enqueueDirectPrompt(
                  parent.id,
                  `All child branches under \`${parent.id}\` have finished (${childSummary}). Synthesize findings to call \`propose_solution\`, spawn a new cohort if budget permits, or conclude.`,
                  { reason: 'all_children_completed', priority: 12 },
                )
                params.scheduleAgentWake(parent.id, 'all_children_completed', 12)
              }
            }
          }
        }
        params.requestQuiescenceCheck()
      },
      onSolutionProposed: (event: SolutionProposedEvent) => {
        params.markStoreEventHandled(
          'solution_proposed',
          (payload) => payload['proposalId'] === event.proposal.id,
        )
        watchdog.recordProposalSubmitted(event.proposal.agentId)
        params.emit({
          type: 'proposal_created',
          runId: event.runId,
          timestamp: nowIso(clock),
          proposal: event.proposal,
        })
        notifyParentOfSolutionProposal(store, router, event.proposal, config.leadFraming)
        evaluator.triggerEvaluation(event.proposal)
      },
    },
  })

  const mcpServer = new LocalMcpServer({
    service: toolService,
    defaultRunId: run.id,
    ...(options.mcpHost !== undefined ? { host: options.mcpHost } : {}),
    ...(options.mcpPort !== undefined ? { port: options.mcpPort } : {}),
  })

  const runner = new AgentRunner({
    runId: run.id,
    store,
    workspaceManager,
    drivers,
    config,
    semaphore,
    router,
    watchdog,
    profileHealth,
    ...(options.ctlBinDir !== undefined ? { ctlBinDir: options.ctlBinDir } : {}),
    ...(options.env !== undefined ? { extraEnv: options.env } : {}),
    ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
    ...(clock !== undefined ? { clock } : {}),
    callbacks: {
      emit: params.emit,
      getMcpEndpointUrl: (agentId) => mcpServer.getAgentEndpointUrl(agentId, run.id),
      isRunActive: params.isRunActive,
      isAgentExpanding: params.isAgentExpanding,
      onReconcileStore: params.reconcileOutOfProcessEvents,
      onCheckRunCaps: params.checkAndHandleRunCaps,
      onStallDetected: params.handleWatchdogStall,
      onAgentFailed: params.handleAgentFailed,
      onAgentSlept: params.requestQuiescenceCheck,
      onSessionExited: params.requestQuiescenceCheck,
      onScheduleWake: params.scheduleAgentWake,
    },
  })

  return {
    semaphore,
    router,
    watchdog,
    profileHealth,
    evaluator,
    toolService,
    mcpServer,
    runner,
  }
}
