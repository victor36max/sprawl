import { extractShortClockTime } from '@/cli/tui-projection'
import {
  buildChatErrorNoticeMessage,
  buildOptimisticHumanEchoMessage,
  buildOptimisticTreeNudgeEchoMessage,
  buildTreeNudgeErrorNoticeMessage,
} from '@/cli/tui-story-beats'
import {
  formatDurationMs,
  saveScopedRunConfig,
  type ConfigFile,
  type ConfigScope,
  type ResolvedRunConfig,
} from '@/config/index'
import type { SwarmOrchestrator } from '@/orchestrator/index'
import type {
  ChannelMessageView,
  ComposerWhiteboardCommand,
  HumanTreeNudgePayload,
} from '@/tui/index'

export interface TuiBridgeNudgeOrchestrator {
  readonly pruneBranch: SwarmOrchestrator['pruneBranch']
  readonly challengeBranch?: SwarmOrchestrator['challengeBranch']
  readonly favorBranch?: SwarmOrchestrator['favorBranch']
  readonly postWhiteboardNote?: SwarmOrchestrator['postWhiteboardNote']
  readonly sendHumanMessage?: SwarmOrchestrator['sendHumanMessage']
  readonly steer: SwarmOrchestrator['steer']
}

export interface TuiBridgeNudgeHost {
  readonly orchestrator: TuiBridgeNudgeOrchestrator
  readonly nowMs: () => number
  readonly pushOptimisticEcho: (message: ChannelMessageView) => number
  readonly removeOptimisticEcho: (echoId: number) => void
  readonly pushLocalNotice: (message: ChannelMessageView) => void
  readonly nextNoticeId: () => number
  readonly reportActionError: (action: string, error: unknown) => void
  readonly sync: () => void
}

function createOptimisticBeat(
  host: TuiBridgeNudgeHost,
  payload: HumanTreeNudgePayload,
): { readonly echoId: number } {
  const isoNow = new Date(host.nowMs()).toISOString()
  const clockTime = extractShortClockTime(isoNow)
  const echoId = host.pushOptimisticEcho(
    buildOptimisticTreeNudgeEchoMessage({
      id: host.nextNoticeId(),
      payload,
      isoNow,
      ...(clockTime !== undefined ? { clockTime } : {}),
    }),
  )
  host.sync()
  return { echoId }
}

function pushNudgeError(
  host: TuiBridgeNudgeHost,
  action: 'prune' | 'challenge' | 'favor',
  agentId: string,
  error: unknown,
): void {
  const isoNow = new Date(host.nowMs()).toISOString()
  const clockTime = extractShortClockTime(isoNow)
  host.pushLocalNotice(
    buildTreeNudgeErrorNoticeMessage({
      id: host.nextNoticeId(),
      action,
      agentId,
      error,
      isoNow,
      ...(clockTime !== undefined ? { clockTime } : {}),
    }),
  )
  host.reportActionError(action, error)
}

export async function executeTuiPruneAction(
  host: TuiBridgeNudgeHost,
  agentId: string,
  reason?: string,
): Promise<void> {
  const trimmedReason = reason?.trim() ?? ''
  const hasReason = trimmedReason.length > 0
  const { echoId } = createOptimisticBeat(host, {
    action: 'prune',
    agentId,
    ...(hasReason
      ? { detail: trimmedReason, loggedToDeadEnds: true }
      : { loggedToDeadEnds: false }),
  })
  try {
    const effectiveReason = hasReason ? trimmedReason : 'Pruned by user from TUI'
    await host.orchestrator.pruneBranch(agentId, effectiveReason, {
      ...(hasReason ? { humanReason: trimmedReason } : {}),
      recordHumanNudge: true,
    })
    host.removeOptimisticEcho(echoId)
    host.sync()
  } catch (error) {
    host.removeOptimisticEcho(echoId)
    pushNudgeError(host, 'prune', agentId, error)
  }
}

export async function executeTuiChallengeAction(
  host: TuiBridgeNudgeHost,
  agentId: string,
): Promise<void> {
  const { echoId } = createOptimisticBeat(host, {
    action: 'challenge',
    agentId,
  })
  try {
    if (host.orchestrator.challengeBranch !== undefined) {
      await host.orchestrator.challengeBranch(agentId)
    } else if (host.orchestrator.sendHumanMessage !== undefined) {
      await host.orchestrator.sendHumanMessage(
        `Challenge branch ${agentId}: dispatch an isolated rival-model Falsifier (kind: "falsifier", challenge_agent_id: "${agentId}") within budget.`,
        { target: 'a0' },
      )
    } else {
      await host.orchestrator.steer(
        { scope: 'agent', agentId: 'a0' },
        `Challenge branch ${agentId} with an isolated rival-model Falsifier.`,
      )
    }
    host.removeOptimisticEcho(echoId)
    host.sync()
  } catch (error) {
    host.removeOptimisticEcho(echoId)
    pushNudgeError(host, 'challenge', agentId, error)
  }
}

export async function executeTuiFavorAction(
  host: TuiBridgeNudgeHost,
  agentId: string,
): Promise<void> {
  const { echoId } = createOptimisticBeat(host, {
    action: 'favor',
    agentId,
  })
  try {
    if (host.orchestrator.favorBranch !== undefined) {
      await host.orchestrator.favorBranch(agentId)
    } else if (host.orchestrator.sendHumanMessage !== undefined) {
      await host.orchestrator.sendHumanMessage(
        `Favor branch ${agentId}: prioritize, inspect, expand around, compose from, or record_elite for ${agentId}.`,
        { target: 'a0' },
      )
    } else {
      await host.orchestrator.steer(
        { scope: 'agent', agentId: 'a0' },
        `Favor branch ${agentId}: build on, compose from, or record_elite for ${agentId}.`,
      )
    }
    host.removeOptimisticEcho(echoId)
    host.sync()
  } catch (error) {
    host.removeOptimisticEcho(echoId)
    pushNudgeError(host, 'favor', agentId, error)
  }
}

export async function executeTuiWhiteboardAction(
  host: TuiBridgeNudgeHost,
  command: ComposerWhiteboardCommand,
  message: string,
  rawInput: string,
): Promise<void> {
  const isoNow = new Date(host.nowMs()).toISOString()
  const clockTime = extractShortClockTime(isoNow)
  const echoId = host.pushOptimisticEcho(
    buildOptimisticHumanEchoMessage({
      id: host.nextNoticeId(),
      targetAgentId: null,
      message,
      command,
      deliveryStatus: 'sent',
      isoNow,
      ...(clockTime !== undefined ? { clockTime } : {}),
    }),
  )
  host.sync()
  try {
    if (host.orchestrator.postWhiteboardNote !== undefined) {
      await host.orchestrator.postWhiteboardNote(command, message)
    } else if (host.orchestrator.sendHumanMessage !== undefined) {
      await host.orchestrator.sendHumanMessage(rawInput)
    } else {
      await host.orchestrator.steer({ scope: 'global' }, rawInput)
    }
    host.removeOptimisticEcho(echoId)
    host.sync()
  } catch (error) {
    host.removeOptimisticEcho(echoId)
    const errIso = new Date(host.nowMs()).toISOString()
    const errClock = extractShortClockTime(errIso)
    host.pushLocalNotice(
      buildChatErrorNoticeMessage({
        id: host.nextNoticeId(),
        targetAgentId: null,
        error,
        command,
        isoNow: errIso,
        ...(errClock !== undefined ? { clockTime: errClock } : {}),
      }),
    )
    host.reportActionError('postWhiteboardNote', error)
  }
}

export function saveTuiGuardrailDefaults(params: {
  readonly scope: ConfigScope
  readonly guardrails: {
    readonly maxConcurrent: number
    readonly maxAgents: number
    readonly maxTimeMs?: number
    readonly maxCost?: number
  }
  readonly config?: ResolvedRunConfig
  readonly cwd?: string
  readonly homeDir?: string
}): string {
  const { scope, guardrails, config, cwd, homeDir } = params
  const configFile: ConfigFile = {
    maxConcurrent: guardrails.maxConcurrent,
    maxAgents: guardrails.maxAgents,
    ...(guardrails.maxTimeMs !== undefined
      ? { maxTime: formatDurationMs(guardrails.maxTimeMs) }
      : {}),
    ...(guardrails.maxCost !== undefined ? { maxCost: guardrails.maxCost } : {}),
    ...(config !== undefined
      ? {
          branchFactor: config.branchFactor,
          maxDepth: config.maxDepth,
          workspaceMode: config.workspaceMode,
          sandbox: config.sandbox,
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
    ...(cwd !== undefined ? { cwd } : {}),
    ...(homeDir !== undefined ? { homeDir } : {}),
    mergeExisting: true,
    clearKeys,
  })
  return saved.path
}
