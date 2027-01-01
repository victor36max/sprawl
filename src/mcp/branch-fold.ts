import {
  findChannelWakeCandidates,
  formatSenderLabel,
  resolveRunDirectoryPath,
} from '@/mcp/tool-helpers'
import type {
  BranchFoldWorkspaceSummary,
  MessagePostedEvent,
  SprawlToolCallbacks,
} from '@/mcp/types'
import {
  BRANCH_FOLD_KIND,
  buildRunAddressingContext,
  DEFAULT_CHANNEL_NAMES,
  formatFalsificationVerdictTag,
  LEAD_COORDINATOR_AGENT_ID,
  mergeAddressingMetadata,
  mergeFalsificationMetadata,
  resolveMessageAddressing,
  type AgentRecord,
  type ChannelRecord,
  type MessageRecord,
  type ResolvedMessageAddressing,
  type RunRecord,
  type SprawlStore,
  type StructuredFalsificationMetadata,
} from '@/store/index'
import { inspectSandboxBranch, inspectWorktreeDiffStats, pathExists } from '@/workspace/index'

const MAX_FOLD_FILES_DISPLAYED = 12

export function normalizeDeclaredArtifacts(artifacts: readonly string[] | undefined): string[] {
  if (artifacts === undefined || artifacts.length === 0) {
    return []
  }
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const entry of artifacts) {
    const trimmed = entry.trim()
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed)
      normalized.push(trimmed)
    }
  }
  return normalized
}

/**
 * Inspects a completed branch's workspace changes for automatic Branch Fold card generation:
 * - `worktree`: git diffstat via `WorkspaceManager.inspectAgentDiff` (or stateless git fallback)
 * - `sandbox`: created/modified file list via `WorkspaceManager.inspectAgentSandbox` (or stateless fallback)
 * - `shared`: graceful no-op (returns `null`, never invokes git)
 */
export async function inspectBranchWorkspaceForFold(params: {
  readonly store: SprawlStore
  readonly callbacks: SprawlToolCallbacks
  readonly run: RunRecord
  readonly target: AgentRecord
}): Promise<BranchFoldWorkspaceSummary | null> {
  const { store, callbacks, run, target } = params

  if (run.workspaceMode === 'shared') {
    return null
  }

  if (run.workspaceMode === 'worktree') {
    try {
      const diffStats =
        callbacks.inspectAgentDiff !== undefined
          ? await callbacks.inspectAgentDiff(target.id)
          : run.baseCommit && (await pathExists(target.workspacePath))
            ? await inspectWorktreeDiffStats({
                worktreePath: target.workspacePath,
                baseCommit: run.baseCommit,
                tempDir: resolveRunDirectoryPath(store, run),
              })
            : null
      if (diffStats === null) {
        return null
      }
      return {
        workspaceMode: 'worktree',
        filesChanged: diffStats.filesChanged,
        insertions: diffStats.insertions,
        deletions: diffStats.deletions,
        changedFiles: [...diffStats.changedFiles],
      }
    } catch {
      return null
    }
  }

  try {
    const sandboxResult =
      callbacks.inspectAgentSandbox !== undefined
        ? await callbacks.inspectAgentSandbox(target.id, { statOnly: true })
        : (await pathExists(target.workspacePath))
          ? await inspectSandboxBranch({
              sandboxPath: target.workspacePath,
              baselineRootPath: run.rootPath,
              statOnly: true,
            })
          : null
    if (sandboxResult === null) {
      return null
    }
    const createdFiles: string[] = []
    const modifiedFiles: string[] = []
    for (const file of sandboxResult.files) {
      if (file.status === 'created') {
        createdFiles.push(file.path)
      } else if (file.status === 'modified') {
        modifiedFiles.push(file.path)
      }
    }
    const changedFiles = [...createdFiles, ...modifiedFiles]
    return {
      workspaceMode: 'sandbox',
      filesChanged: changedFiles.length,
      changedFiles,
      createdFiles,
      modifiedFiles,
    }
  } catch {
    return null
  }
}

function formatCappedFileList(files: readonly string[]): string {
  if (files.length <= MAX_FOLD_FILES_DISPLAYED) {
    return files.join(', ')
  }
  const head = files.slice(0, MAX_FOLD_FILES_DISPLAYED).join(', ')
  const remaining = files.length - MAX_FOLD_FILES_DISPLAYED
  return `${head} (+${String(remaining)} more)`
}

function formatWorkspaceSummaryLine(summary: BranchFoldWorkspaceSummary): string {
  if (summary.workspaceMode === 'worktree') {
    if (summary.filesChanged === 0) {
      return 'Changes (worktree): no workspace edits'
    }
    const ins = summary.insertions ?? 0
    const del = summary.deletions ?? 0
    const fileList =
      summary.changedFiles.length > 0 ? ` — ${formatCappedFileList(summary.changedFiles)}` : ''
    return `Changes (worktree): ${String(summary.filesChanged)} file(s) (+${String(ins)}/-${String(del)})${fileList}`
  }

  if (summary.filesChanged === 0) {
    return 'Changes (sandbox): no workspace edits'
  }
  const created = summary.createdFiles ?? []
  const modified = summary.modifiedFiles ?? []
  const parts: string[] = []
  if (created.length > 0) {
    parts.push(`created: ${formatCappedFileList(created)}`)
  }
  if (modified.length > 0) {
    parts.push(`modified: ${formatCappedFileList(modified)}`)
  }
  const detail = parts.length > 0 ? ` — ${parts.join('; ')}` : ''
  return `Changes (sandbox): ${String(summary.filesChanged)} file(s) (${String(created.length)} created, ${String(modified.length)} modified)${detail}`
}

/**
 * Formats a compact, structured Branch Fold outcome card posted when a branch completes.
 */
export function formatBranchFoldCard(params: {
  readonly target: Pick<AgentRecord, 'id' | 'hypothesis' | 'angle'>
  readonly caller: Pick<AgentRecord, 'id'>
  readonly completedAgents: readonly Pick<AgentRecord, 'id'>[]
  readonly summary: string | null
  readonly artifacts: readonly string[]
  readonly workspaceSummary: BranchFoldWorkspaceSummary | null
  readonly falsification?: StructuredFalsificationMetadata
}): string {
  const { target, caller, completedAgents, summary, artifacts, workspaceSummary, falsification } =
    params
  const bySuffix = caller.id !== target.id ? ` by ${caller.id}` : ''
  const lines: string[] = [
    `[Branch Fold] ${target.id} (completed${bySuffix})`,
    `Hypothesis: ${target.hypothesis}`,
  ]

  if (falsification?.verdict !== undefined) {
    lines.push(`Verdict: ${formatFalsificationVerdictTag(falsification.verdict)}`)
  }

  const trimmedSummary = summary?.trim() ?? ''
  if (trimmedSummary.length > 0) {
    lines.push(`Summary: ${trimmedSummary}`)
  } else {
    lines.push(`Summary: Completed branch ${target.id}.`)
  }

  if (falsification?.repro_command !== undefined) {
    lines.push(`Repro Command: ${falsification.repro_command}`)
  }

  if (falsification?.evidence !== undefined) {
    lines.push(`Evidence: ${falsification.evidence}`)
  }

  if (artifacts.length > 0) {
    lines.push(`Artifacts: ${artifacts.join(', ')}`)
  }

  if (workspaceSummary !== null) {
    lines.push(formatWorkspaceSummaryLine(workspaceSummary))
  }

  if (completedAgents.length > 1) {
    lines.push(
      `Folded subtree (${String(completedAgents.length)}): ${completedAgents.map((a) => a.id).join(', ')}`,
    )
  }

  return lines.join('\n')
}

/**
 * Resolves the parent's scoped channel where the completed branch's Branch Fold card
 * should be posted (`target.scopedChannelId`, or scoped channel owned by `target.parentId`).
 */
export function resolveParentScopedChannelForFold(
  store: SprawlStore,
  runId: string,
  target: Pick<AgentRecord, 'parentId' | 'scopedChannelId'>,
): ChannelRecord | null {
  if (target.scopedChannelId !== null) {
    const channel = store.getChannel(target.scopedChannelId)
    if (channel !== null && channel.runId === runId) {
      return channel
    }
  }
  if (target.parentId !== null) {
    const scopedChannels = store.getChannelsByRun(runId, 'scoped')
    for (let i = scopedChannels.length - 1; i >= 0; i -= 1) {
      const channel = scopedChannels[i]
      if (channel !== undefined && channel.ownerAgentId === target.parentId) {
        return channel
      }
    }
    if (target.parentId === LEAD_COORDINATOR_AGENT_ID) {
      return store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.rootScoped)
    }
  }
  return null
}

/**
 * Collects scoped cohort channel IDs owned by any agent in the completed subtree
 * (e.g., `#cohort-<completedId>` and any deeper `#cohort-*` channels).
 */
export function collectCompletedCohortChannelIds(
  store: SprawlStore,
  runId: string,
  completedAgentIds: ReadonlySet<string>,
): string[] {
  const scopedChannels = store.getChannelsByRun(runId, 'scoped')
  const channelIds: string[] = []
  for (const channel of scopedChannels) {
    if (channel.ownerAgentId !== null && completedAgentIds.has(channel.ownerAgentId)) {
      channelIds.push(channel.id)
    }
  }
  return channelIds
}

export interface PostedFoldArtifacts {
  readonly foldMessage: MessageRecord | null
  readonly publishedFindingsMessage: MessageRecord | null
  readonly foldedMessageCount: number
  readonly messagePostedEvents: readonly MessagePostedEvent[]
}

function postFoldCardToChannel(params: {
  readonly store: SprawlStore
  readonly runId: string
  readonly caller: AgentRecord
  readonly target: AgentRecord
  readonly channel: ChannelRecord
  readonly logicalChannel: 'scoped' | 'findings'
  readonly body: string
  readonly metadata: Readonly<Record<string, unknown>> | null
  readonly addressing: ResolvedMessageAddressing
  readonly knownAgentIds: ReadonlySet<string>
  readonly leadAgentId: string | null
  readonly messagePostedEvents: MessagePostedEvent[]
}): MessageRecord {
  const {
    store,
    runId,
    caller,
    target,
    channel,
    logicalChannel,
    body,
    metadata,
    addressing,
    knownAgentIds,
    leadAgentId,
    messagePostedEvents,
  } = params

  const message = store.postChannelMessage({
    runId,
    channelId: channel.id,
    senderAgentId: caller.id,
    senderLabel: formatSenderLabel(caller),
    body,
    metadata,
    markReadForSender: true,
  })

  const wakeIds = findChannelWakeCandidates({
    store,
    runId,
    sender: caller,
    channel,
    message,
    knownAgentIds,
    leadAgentId,
  })

  store.appendEvent({
    runId,
    agentId: caller.id,
    kind: 'message_posted',
    payload: {
      messageId: message.id,
      channelId: channel.id,
      channelName: channel.name,
      channelKind: channel.kind,
      logicalChannel,
      kind: BRANCH_FOLD_KIND,
      targetAgentId: target.id,
      wakeCandidateAgentIds: wakeIds,
      ...(addressing.mentions.length > 0 ? { mentions: [...addressing.mentions] } : {}),
      ...(addressing.wakeTargets.length > 0 ? { wakeTargets: [...addressing.wakeTargets] } : {}),
      ...(addressing.wakeAll ? { wakeAll: true } : {}),
    },
  })

  messagePostedEvents.push({
    runId,
    agentId: caller.id,
    channel,
    message,
    wakeCandidateAgentIds: wakeIds,
  })

  return message
}

/**
 * Atomically posts the Branch Fold outcome card to the parent's scoped channel (and
 * optionally `#findings` when `publish: true`, obeying targeted wakeup rules), marks
 * earlier raw `#cohort-<completedId>` and full-subtree chatter as folded
 * (`metadata.foldedChildId`), and records `message_posted` events in SQLite.
 */
export function persistBranchFoldAndMarkChatter(params: {
  readonly store: SprawlStore
  readonly run: RunRecord
  readonly caller: AgentRecord
  readonly target: AgentRecord
  readonly completedAgents: readonly AgentRecord[]
  readonly previousStatuses: Readonly<Record<string, AgentRecord['status']>>
  readonly summary: string | null
  readonly artifacts: readonly string[]
  readonly publish: boolean
  readonly workspaceSummary: BranchFoldWorkspaceSummary | null
  readonly falsification?: StructuredFalsificationMetadata
}): PostedFoldArtifacts {
  const {
    store,
    run,
    caller,
    target,
    completedAgents,
    previousStatuses,
    summary,
    artifacts,
    publish,
    workspaceSummary,
    falsification,
  } = params

  return store.transaction(() => {
    const completedAgentIds = completedAgents.map((agent) => agent.id)
    const fullSubtreeAgentIds = [
      target.id,
      ...store.getAgentDescendants(target.id).map((agent) => agent.id),
    ]
    const fullSubtreeAgentIdSet = new Set(fullSubtreeAgentIds)
    const runAgents = store.listAgents(run.id)
    const { knownAgentIds, leadAgentId } = buildRunAddressingContext(runAgents)

    const foldBody = formatBranchFoldCard({
      target,
      caller,
      completedAgents,
      summary,
      artifacts,
      workspaceSummary,
      ...(falsification !== undefined ? { falsification } : {}),
    })

    const baseMetadata: Record<string, unknown> = {
      kind: BRANCH_FOLD_KIND,
      targetAgentId: target.id,
      callerAgentId: caller.id,
      parentAgentId: target.parentId,
      completedAgentIds,
      ...(target.specialization !== null ? { specialization: target.specialization } : {}),
      ...(artifacts.length > 0 ? { artifacts: [...artifacts] } : {}),
      ...(workspaceSummary !== null ? { workspaceSummary } : {}),
      ...(publish ? { published: true } : {}),
    }

    const withFalsification = mergeFalsificationMetadata(baseMetadata, falsification)
    const addressing = resolveMessageAddressing({
      body: foldBody,
      ...(withFalsification !== null ? { metadata: withFalsification } : {}),
      sender: caller,
      runAgents,
    })
    const foldMetadata = mergeAddressingMetadata(withFalsification, addressing)

    const messagePostedEvents: MessagePostedEvent[] = []
    let foldMessage: MessageRecord | null = null
    let publishedFindingsMessage: MessageRecord | null = null
    const foldedMessageIds = new Set<number>()

    const parentScopedChannel = resolveParentScopedChannelForFold(store, run.id, target)
    if (parentScopedChannel !== null) {
      foldMessage = postFoldCardToChannel({
        store,
        runId: run.id,
        caller,
        target,
        channel: parentScopedChannel,
        logicalChannel: 'scoped',
        body: foldBody,
        metadata: foldMetadata,
        addressing,
        knownAgentIds,
        leadAgentId,
        messagePostedEvents,
      })

      // Mark earlier raw chatter sent by the full target subtree in parent's scoped channel as folded
      const foldedInParent = store.markMessagesFolded({
        runId: run.id,
        foldedChildId: target.id,
        foldedByMessageId: foldMessage.id,
        channelIds: [parentScopedChannel.id],
        senderAgentIds: fullSubtreeAgentIds,
        beforeMessageId: foldMessage.id,
      })
      for (const id of foldedInParent) {
        foldedMessageIds.add(id)
      }
    }

    // Mark all raw chatter in `#cohort-<targetId>` and any descendant cohort channels as folded
    const completedCohortChannelIds = collectCompletedCohortChannelIds(
      store,
      run.id,
      fullSubtreeAgentIdSet,
    )
    if (completedCohortChannelIds.length > 0) {
      const foldedInCohorts = store.markMessagesFolded({
        runId: run.id,
        foldedChildId: target.id,
        ...(foldMessage !== null ? { foldedByMessageId: foldMessage.id } : {}),
        channelIds: completedCohortChannelIds,
      })
      for (const id of foldedInCohorts) {
        foldedMessageIds.add(id)
      }
    }

    if (publish) {
      const findingsChannel = store.getChannelByName(run.id, DEFAULT_CHANNEL_NAMES.findings)
      if (findingsChannel !== null) {
        publishedFindingsMessage = postFoldCardToChannel({
          store,
          runId: run.id,
          caller,
          target,
          channel: findingsChannel,
          logicalChannel: 'findings',
          body: foldBody,
          metadata: foldMetadata,
          addressing,
          knownAgentIds,
          leadAgentId,
          messagePostedEvents,
        })
      }
    }

    store.appendEvent({
      runId: run.id,
      agentId: caller.id,
      kind: 'branch_completed',
      payload: {
        callerAgentId: caller.id,
        parentAgentId: target.parentId,
        targetAgentId: target.id,
        completedAgentIds,
        previousStatuses,
        summary,
        ...(artifacts.length > 0 ? { artifacts: [...artifacts] } : {}),
        ...(publish ? { publish: true } : {}),
        ...(falsification !== undefined ? { falsification } : {}),
        foldMessageId: foldMessage?.id ?? null,
        publishedFindingsMessageId: publishedFindingsMessage?.id ?? null,
        foldedMessageCount: foldedMessageIds.size,
      },
    })

    return {
      foldMessage,
      publishedFindingsMessage,
      foldedMessageCount: foldedMessageIds.size,
      messagePostedEvents,
    }
  })
}
