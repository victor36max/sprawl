import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { formatZodIssues, McpToolError, normalizeMcpToolError } from '@/mcp/types'
import { assertSafePathSegment, type DeadEndMetadata, type SprawlStore } from '@/store/index'
import {
  StoreError,
  StoreNotFoundError,
  StoreValidationError,
  type AgentRecord,
  type RunRecord,
} from '@/store/types'

export function defaultChildId(parent: AgentRecord, index: number): string {
  const shortSuffix = randomUUID().replace(/-/g, '').slice(0, 8)
  const candidate = `${parent.id}-c${String(index + 1)}-${shortSuffix}`
  if (candidate.length <= 120) {
    return candidate
  }
  return `a-${shortSuffix}-${String(index + 1)}`
}

export function defaultChildWorkspacePath(
  store: SprawlStore,
  run: RunRecord,
  childId: string,
): string {
  if (run.workspaceMode === 'shared') {
    return run.rootPath
  }
  if (store.runDir !== null) {
    return run.workspaceMode === 'worktree'
      ? store.runDir.worktreePath(childId)
      : store.runDir.sandboxPath(childId)
  }
  const bucket = run.workspaceMode === 'worktree' ? 'worktrees' : 'sandboxes'
  const safeChildId = assertSafePathSegment(childId, 'agentId')
  if (store.dbPath !== ':memory:') {
    return join(dirname(resolve(store.dbPath)), bucket, safeChildId)
  }
  return join(run.rootPath, '.sprawl', 'runs', run.id, bucket, safeChildId)
}

export function parseOrThrow<T>(
  schema: {
    safeParse(input: unknown):
      | { success: true; data: T }
      | {
          success: false
          error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }
        }
  },
  rawInput: unknown,
): T {
  const parsed = schema.safeParse(rawInput)
  if (!parsed.success) {
    throw new McpToolError('INVALID_INPUT', formatZodIssues(parsed.error.issues))
  }
  return parsed.data
}

export function normalizeStoreError(error: unknown): McpToolError {
  if (error instanceof McpToolError) {
    return error
  }
  if (error instanceof StoreNotFoundError) {
    return new McpToolError('NOT_FOUND', error.message, undefined, { cause: error })
  }
  if (error instanceof StoreValidationError) {
    return new McpToolError('INVALID_INPUT', error.message, undefined, { cause: error })
  }
  if (error instanceof StoreError) {
    return new McpToolError(
      'INTERNAL_ERROR',
      error.message,
      { storeCode: error.code },
      { cause: error },
    )
  }
  return normalizeMcpToolError(error)
}

export function formatSenderLabel(agent: AgentRecord): string {
  return `${agent.id} (${agent.profileName})`
}

export function formatPruneSummary(
  parent: AgentRecord,
  target: AgentRecord,
  prunedAgents: readonly AgentRecord[],
  reason: string,
  deadEnd: DeadEndMetadata,
  explicitFields: {
    readonly rootCause?: string
    readonly evidence?: string
    readonly reopenIf?: string
  },
): string {
  const prunedIds = prunedAgents.map((agent) => agent.id).join(', ')
  const lines = [
    `[Pruned Branch] ${target.id} (pruned by ${parent.id})`,
    `Hypothesis: ${target.hypothesis}`,
    `Angle: ${target.angle}`,
    `Reason: ${reason}`,
  ]
  if (explicitFields.rootCause !== undefined && explicitFields.rootCause !== reason) {
    lines.push(`Root Cause: ${deadEnd.rootCause}`)
  }
  if (deadEnd.evidence !== undefined) {
    lines.push(`Evidence: ${deadEnd.evidence}`)
  }
  if (explicitFields.reopenIf !== undefined) {
    lines.push(`Reopen If: ${deadEnd.reopenIf}`)
  }
  lines.push(`Pruned agents (${String(prunedAgents.length)}): ${prunedIds}`)
  return lines.join('\n')
}
