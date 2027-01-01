import { normalizeStoreError, parseOrThrow } from '@/mcp/tool-helpers'
import {
  forgetFactInputSchema,
  listMemoryInputSchema,
  McpToolError,
  rememberFactInputSchema,
  type ForgetFactToolInput,
  type ForgetFactToolResult,
  type ListMemoryToolInput,
  type ListMemoryToolResult,
  type RememberFactToolInput,
  type RememberFactToolResult,
  type ToolExecutionContext,
} from '@/mcp/types'
import {
  forgetProjectFact,
  isLeadCoordinatorAgent,
  loadProjectMemory,
  rememberProjectFact,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type Clock,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'

function resolveRunAndAgentForMemory(
  store: SprawlStore,
  context: ToolExecutionContext,
): { readonly run: RunRecord; readonly agent: AgentRecord } {
  const run = store.getRun(context.runId)
  if (!run) {
    throw new McpToolError('NOT_FOUND', `Run "${context.runId}" not found`)
  }
  const agent = store.getAgent(context.agentId)
  if (!agent) {
    throw new McpToolError('NOT_FOUND', `Agent "${context.agentId}" not found`)
  }
  if (agent.runId !== run.id) {
    throw new McpToolError(
      'CHANNEL_ACCESS_DENIED',
      `Agent "${agent.id}" belongs to run "${agent.runId}", not "${run.id}"`,
    )
  }
  return { run, agent }
}

function assertLeadCanMutateMemory(
  agent: AgentRecord,
  action: 'remember_fact' | 'forget_fact',
): void {
  if (TERMINAL_AGENT_STATUSES.has(agent.status)) {
    throw new McpToolError(
      'AGENT_NOT_ACTIVE',
      `Agent "${agent.id}" cannot call ${action} while in terminal status "${agent.status}"`,
      { agentId: agent.id, status: agent.status },
    )
  }
  if (!isLeadCoordinatorAgent(agent)) {
    throw new McpToolError(
      'ROLE_PERMISSION_DENIED',
      `Agent "${agent.id}" cannot call ${action}: persistent cross-run project memory (.sprawl/memory.md) is gated to Lead (a0). Post verified discoveries to #findings or #dead-ends so a0 can decide what to persist.`,
      { agentId: agent.id, tool: action },
    )
  }
}

export function executeRememberFact(params: {
  readonly store: SprawlStore
  readonly context: ToolExecutionContext
  readonly rawInput: RememberFactToolInput
  readonly clock?: Clock
}): RememberFactToolResult {
  try {
    const input = parseOrThrow(rememberFactInputSchema, params.rawInput)
    const { run, agent } = resolveRunAndAgentForMemory(params.store, params.context)
    assertLeadCanMutateMemory(agent, 'remember_fact')

    const result = rememberProjectFact({
      rootPath: run.rootPath,
      kind: input.kind,
      summary: input.summary,
      ...(input.root_cause !== undefined ? { rootCause: input.root_cause } : {}),
      ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
      ...(input.reopen_if !== undefined ? { reopenIf: input.reopen_if } : {}),
      ...(input.paths !== undefined ? { paths: input.paths } : {}),
      runId: run.id,
      ...(run.baseCommit !== null ? { baseCommit: run.baseCommit } : {}),
      workspacePath: agent.workspacePath,
      ...(params.clock !== undefined ? { clock: params.clock } : {}),
    })

    params.store.transaction(() => {
      params.store.touchAgentActivity(agent.id)
      params.store.appendEvent({
        runId: run.id,
        agentId: agent.id,
        kind: 'memory_fact_remembered',
        payload: {
          factId: result.entry.id,
          factKind: result.entry.kind,
          deduplicated: result.deduplicated,
          paths: result.entry.paths ?? [],
        },
      })
    })

    return result
  } catch (error) {
    throw normalizeStoreError(error)
  }
}

export function executeForgetFact(params: {
  readonly store: SprawlStore
  readonly context: ToolExecutionContext
  readonly rawInput: ForgetFactToolInput
  readonly clock?: Clock
}): ForgetFactToolResult {
  try {
    const input = parseOrThrow(forgetFactInputSchema, params.rawInput)
    const { run, agent } = resolveRunAndAgentForMemory(params.store, params.context)
    assertLeadCanMutateMemory(agent, 'forget_fact')

    const result = forgetProjectFact({
      rootPath: run.rootPath,
      id: input.id,
      ...(params.clock !== undefined ? { clock: params.clock } : {}),
    })

    params.store.transaction(() => {
      params.store.touchAgentActivity(agent.id)
      params.store.appendEvent({
        runId: run.id,
        agentId: agent.id,
        kind: 'memory_fact_forgotten',
        payload: {
          factId: result.removed.id,
          factKind: result.removed.kind,
        },
      })
    })

    return result
  } catch (error) {
    throw normalizeStoreError(error)
  }
}

export function executeListMemory(params: {
  readonly store: SprawlStore
  readonly context: ToolExecutionContext
  readonly rawInput?: ListMemoryToolInput
  readonly clock?: Clock
}): ListMemoryToolResult {
  try {
    const input = parseOrThrow(listMemoryInputSchema, params.rawInput ?? {})
    const { run } = resolveRunAndAgentForMemory(params.store, params.context)
    const loaded = loadProjectMemory(
      run.rootPath,
      params.clock !== undefined ? { clock: params.clock } : undefined,
    )
    const includeExpired = input.include_expired === true
    const entries = includeExpired
      ? loaded.entries
      : loaded.entries.filter((entry) => entry.kind !== 'dead_end' || entry.status === 'active')

    return {
      rootPath: loaded.rootPath,
      paths: loaded.paths,
      exists: loaded.exists,
      entries,
      totalEntries: loaded.entries.length,
      activeCount: loaded.activeInvariants.length + loaded.activeDeadEnds.length,
      expiredCount: loaded.expiredDeadEnds.length,
      newlyExpiredIds: loaded.newlyExpiredIds,
    }
  } catch (error) {
    throw normalizeStoreError(error)
  }
}
