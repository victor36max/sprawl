import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AgentStartOptions, AgentTurnEvent } from '@/adapters/driver'
import { getEnvPath, mergeEnvRecords, prependEnvPath } from '@/adapters/path-utils'
import type { ResolvedRunConfig } from '@/config/loader'
import { buildWorkerInitialPrompt, buildWorkerSystemPrompt } from '@/orchestrator/prompts'
import type { MessageRouter } from '@/orchestrator/router'
import {
  DEFAULT_CHANNEL_NAMES,
  nowIso,
  type AgentRecord,
  type Clock,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import type { WorkspaceManager } from '@/workspace/manager'

export interface BuildChildAgentEnvParams {
  readonly runId: string
  readonly agent: AgentRecord
  readonly sharedDir: string
  readonly agentSharedDir: string
  readonly dbPath: string
  readonly workspaceEnv?: Readonly<Record<string, string>>
  readonly extraEnv?: Readonly<Record<string, string>>
  readonly ctlBinDir?: string
}

export function buildChildAgentEnv(params: BuildChildAgentEnvParams): Record<string, string> {
  const mergedOverrides = mergeEnvRecords(params.workspaceEnv ?? {}, params.extraEnv)
  const env: Record<string, string> = {
    SPRAWL_WORKSPACE_PATH: params.agent.workspacePath,
    SPRAWL_SHARED_DIR: params.sharedDir,
    SPRAWL_AGENT_SHARED_DIR: params.agentSharedDir,
    ...mergedOverrides,
    SPRAWL_RUN_ID: params.runId,
    SPRAWL_AGENT_ID: params.agent.id,
    SPRAWL_DB_PATH: params.dbPath,
  }

  if (params.ctlBinDir !== undefined && params.ctlBinDir.length > 0) {
    const existingEnvPath = getEnvPath(env)
    if (existingEnvPath === undefined) {
      const ambientPath = getEnvPath(process.env)
      if (ambientPath !== undefined) {
        env['PATH'] = ambientPath
      }
    }
    prependEnvPath(env, params.ctlBinDir)
  }

  return env
}

export interface PrepareFreshAgentStartOptionsParams {
  readonly runId: string
  readonly store: SprawlStore
  readonly workspaceManager: WorkspaceManager
  readonly config: ResolvedRunConfig
  readonly router: MessageRouter
  readonly run: RunRecord
  readonly agent: AgentRecord
  readonly resumed: boolean
  readonly isWake: boolean
  readonly mcpEndpointUrl: string
  readonly stopGraceMs: number
  readonly ctlBinDir?: string
  readonly extraEnv?: Readonly<Record<string, string>>
}

export type PrepareFreshAgentStartOptionsResult =
  | { readonly kind: 'no_pending_work' }
  | { readonly kind: 'ready'; readonly startOptions: AgentStartOptions }

export function prepareFreshAgentStartOptions(
  params: PrepareFreshAgentStartOptionsParams,
): PrepareFreshAgentStartOptionsResult {
  const { runId, store, workspaceManager, config, router, run, agent } = params
  const parent = agent.parentId !== null ? store.getAgent(agent.parentId) : null
  const findingsChannel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.findings)
  const deadEndsChannel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.deadEnds)
  const findings =
    findingsChannel !== null
      ? store.readMessages({
          agentId: agent.id,
          channelId: findingsChannel.id,
          unreadOnly: false,
          advanceWatermark: false,
        }).messages
      : []
  const deadEnds =
    deadEndsChannel !== null
      ? store.readMessages({
          agentId: agent.id,
          channelId: deadEndsChannel.id,
          unreadOnly: false,
          advanceWatermark: false,
        }).messages
      : []

  let initialPrompt: string
  if (params.isWake) {
    const digest = router.drainWakeDigest(agent.id)
    if (digest.action !== 'send_turn') {
      return { kind: 'no_pending_work' }
    }
    initialPrompt = digest.message
  } else {
    initialPrompt = buildWorkerInitialPrompt({
      run,
      agent,
      parent,
      findings,
      deadEnds,
      resumed: params.resumed,
    })
    // If pending direct prompts arrived before initial launch (e.g. human steering on resume), append them.
    const pending = router.drainWakeDigest(agent.id)
    if (pending.action === 'send_turn') {
      initialPrompt = `${initialPrompt}\n\n${pending.message}`
    }
  }

  const workspace = workspaceManager.getAgentWorkspace(agent.id)
  const agentSharedDir =
    workspace?.agentSharedDir ?? join(workspaceManager.directories.sharedDir, agent.id)
  const systemPrompt = buildWorkerSystemPrompt({
    run,
    agent,
    parent,
    sharedDir: workspaceManager.directories.sharedDir,
    agentSharedDir,
  })

  const env = buildChildAgentEnv({
    runId,
    agent,
    sharedDir: workspaceManager.directories.sharedDir,
    agentSharedDir,
    dbPath: store.dbPath,
    ...(workspace?.env !== undefined ? { workspaceEnv: workspace.env } : {}),
    ...(params.extraEnv !== undefined ? { extraEnv: params.extraEnv } : {}),
    ...(params.ctlBinDir !== undefined ? { ctlBinDir: params.ctlBinDir } : {}),
  })

  return {
    kind: 'ready',
    startOptions: {
      agentId: agent.id,
      runId,
      workspacePath: agent.workspacePath,
      systemPrompt,
      initialPrompt,
      mcpEndpointUrl: params.mcpEndpointUrl,
      env,
      sandbox: config.sandbox,
      runDir: workspaceManager.directories.runDir,
      stopGraceMs: params.stopGraceMs,
      ...(agent.cliSessionId !== null ? { resumeSessionId: agent.cliSessionId } : {}),
    },
  }
}

export interface NormalizedAgentUsage {
  readonly tokensIn: number
  readonly tokensOut: number
  readonly costUsd: number
}

export function normalizeAgentUsageEvent(
  event: Pick<AgentTurnEvent, 'tokensIn' | 'tokensOut' | 'costUsd'>,
): NormalizedAgentUsage {
  const tokensIn =
    event.tokensIn !== undefined && Number.isInteger(event.tokensIn) && event.tokensIn >= 0
      ? event.tokensIn
      : 0
  const tokensOut =
    event.tokensOut !== undefined && Number.isInteger(event.tokensOut) && event.tokensOut >= 0
      ? event.tokensOut
      : 0
  const costUsd =
    event.costUsd !== undefined && Number.isFinite(event.costUsd) && event.costUsd >= 0
      ? event.costUsd
      : 0
  return { tokensIn, tokensOut, costUsd }
}

export function enqueueAgentEventLog(params: {
  readonly logsDir: string
  readonly agentId: string
  readonly event: AgentTurnEvent
  readonly logWrites: Map<string, Promise<void>>
  readonly clock?: Clock
}): void {
  const logPath = join(params.logsDir, `${params.agentId}.jsonl`)
  const line = `${JSON.stringify({ timestamp: nowIso(params.clock), ...params.event })}\n`
  const previous = params.logWrites.get(params.agentId) ?? Promise.resolve()
  const next = previous
    .then(async () => {
      await mkdir(dirname(logPath), { recursive: true })
      await appendFile(logPath, line, 'utf8')
    })
    .catch(() => {
      // Best-effort log persistence; never crash agent loop on log IO failure.
    })
  params.logWrites.set(params.agentId, next)
}
