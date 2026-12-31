import { open, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { isRecord } from '@/adapters/driver'
import { spawnManagedProcess } from '@/adapters/process'
import {
  DEFAULT_CHANNEL_NAMES,
  RUN_STATUSES,
  type AgentRecord,
  type ProposalRecord,
  type RunRecord,
  type SprawlStore,
} from '@/store/index'
import {
  DEFAULT_CRITIC_ARTIFACT_MAX_CHARS,
  DEFAULT_CRITIC_DEAD_ENDS_LIMIT,
  DEFAULT_CRITIC_DIFF_MAX_CHARS,
  truncateText,
  type CriticFollowUpContext,
  type CriticVerdictParseResult,
  type ParsedCriticVerdict,
  type WorkspaceArtifactEvidence,
  type WorkspaceEvidence,
} from '@/verify/types'
import { SPRAWL_EXCLUDE_PATHSPEC } from '@/workspace/git'

const GIT_CAPTURE_TIMEOUT_MS = 10_000
const MAX_GIT_CAPTURE_BYTES = 262_144
const MAX_ARTIFACT_READ_BYTES = 65_536
const DEFAULT_MAX_UNTRACKED_FILES = 20
const DEFAULT_MAX_UNTRACKED_TOTAL_CHARS = 16_000

function isPathInsideRoot(candidatePath: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir)
  const resolvedCandidate = path.resolve(candidatePath)
  const rel = path.relative(resolvedRoot, resolvedCandidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

async function resolveRealRoot(rootDir: string): Promise<string | null> {
  try {
    return await realpath(rootDir)
  } catch {
    return null
  }
}

interface RunGitReadonlyOptions {
  readonly signal?: AbortSignal
  readonly maxBytes?: number
  readonly trimEnd?: boolean
}

async function runGitReadonly(
  workspacePath: string,
  args: readonly string[],
  options: RunGitReadonlyOptions = {},
): Promise<string | null> {
  if (options.signal?.aborted) {
    return null
  }

  const maxBytes = options.maxBytes ?? MAX_GIT_CAPTURE_BYTES
  const managed = spawnManagedProcess({
    command: 'git',
    args,
    cwd: workspacePath,
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    stopGraceMs: 500,
  })

  const stdoutChunks: Buffer[] = []
  let capturedBytes = 0
  managed.child.stdout.on('data', (chunk: Buffer) => {
    if (capturedBytes >= maxBytes) {
      return
    }
    const remaining = maxBytes - capturedBytes
    if (chunk.length <= remaining) {
      stdoutChunks.push(chunk)
      capturedBytes += chunk.length
    } else {
      stdoutChunks.push(chunk.subarray(0, remaining))
      capturedBytes = maxBytes
    }
  })
  // Drain stderr continuously so large git warnings/errors cannot stall the child pipe.
  managed.child.stderr.resume()
  managed.child.stdin.end()

  let timedOut = false
  let aborted = false
  const timer = setTimeout(() => {
    timedOut = true
    void managed.stop('SIGTERM', { graceMs: 500 })
  }, GIT_CAPTURE_TIMEOUT_MS)
  timer.unref()

  const onAbort = (): void => {
    aborted = true
    void managed.stop('SIGTERM', { graceMs: 500 })
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const info = await managed.exited
    if (timedOut || aborted || info.spawnError !== undefined || info.exitCode !== 0) {
      return null
    }
    const decoded = Buffer.concat(stdoutChunks).toString('utf8')
    return options.trimEnd === false ? decoded : decoded.trimEnd()
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    await managed.stop('SIGTERM', { graceMs: 500 })
  }
}

async function readContainedFileEvidence(params: {
  readonly displayPath: string
  readonly resolvedPath: string
  readonly lexicalAllowedRoots: readonly string[]
  readonly realAllowedRoots: readonly string[]
  readonly maxChars: number
  readonly missingNote: string
}): Promise<WorkspaceArtifactEvidence> {
  const {
    displayPath,
    resolvedPath,
    lexicalAllowedRoots,
    realAllowedRoots,
    maxChars,
    missingNote,
  } = params

  const insideLexical = lexicalAllowedRoots.some((root) => isPathInsideRoot(resolvedPath, root))
  if (!insideLexical) {
    return {
      path: displayPath,
      exists: false,
      preview: null,
      note: 'Skipped: path lies outside the isolated workspace and shared directory',
    }
  }

  let realCandidate: string
  try {
    realCandidate = await realpath(resolvedPath)
  } catch {
    return {
      path: displayPath,
      exists: false,
      preview: null,
      note: missingNote,
    }
  }

  const insideReal = realAllowedRoots.some((root) => isPathInsideRoot(realCandidate, root))
  if (!insideReal) {
    return {
      path: displayPath,
      exists: false,
      preview: null,
      note: 'Skipped: path resolves outside the isolated workspace and shared directory',
    }
  }

  try {
    const info = await stat(realCandidate)
    if (!info.isFile()) {
      return {
        path: displayPath,
        exists: true,
        preview: null,
        note: info.isDirectory() ? 'Directory artifact' : 'Non-regular file artifact',
      }
    }

    const bytesToRead = Math.min(info.size, MAX_ARTIFACT_READ_BYTES)
    const buffer = Buffer.alloc(bytesToRead)
    let bytesRead = 0
    if (bytesToRead > 0) {
      const handle = await open(realCandidate, 'r')
      try {
        const result = await handle.read(buffer, 0, bytesToRead, 0)
        bytesRead = result.bytesRead
      } finally {
        await handle.close()
      }
    }

    const slice = bytesRead < buffer.length ? buffer.subarray(0, bytesRead) : buffer
    if (slice.includes(0)) {
      return {
        path: displayPath,
        exists: true,
        preview: null,
        note: `Binary file (${String(info.size)} bytes)`,
      }
    }

    const text = slice.toString('utf8')
    return {
      path: displayPath,
      exists: true,
      preview: truncateText(text, maxChars),
      ...(info.size > MAX_ARTIFACT_READ_BYTES
        ? {
            note: `Previewed first ${String(MAX_ARTIFACT_READ_BYTES)} of ${String(info.size)} bytes`,
          }
        : {}),
    }
  } catch {
    return {
      path: displayPath,
      exists: false,
      preview: null,
      note: missingNote,
    }
  }
}

export interface CollectWorkspaceEvidenceOptions {
  readonly mode: RunRecord['mode']
  readonly workspacePath: string
  readonly baseCommit?: string | null
  readonly sharedDir?: string
  readonly artifacts: readonly string[]
  readonly diffOverride?: string | null
  readonly maxDiffChars?: number
  readonly maxArtifactChars?: number
  readonly maxUntrackedFiles?: number
  readonly maxUntrackedTotalChars?: number
  readonly signal?: AbortSignal
}

export async function collectWorkspaceEvidence(
  options: CollectWorkspaceEvidenceOptions,
): Promise<WorkspaceEvidence> {
  if (options.signal?.aborted) {
    return { diff: null, statusSummary: null, artifacts: [], untrackedFiles: [] }
  }

  const maxDiffChars = options.maxDiffChars ?? DEFAULT_CRITIC_DIFF_MAX_CHARS
  const maxArtifactChars = options.maxArtifactChars ?? DEFAULT_CRITIC_ARTIFACT_MAX_CHARS
  const maxUntrackedFiles = options.maxUntrackedFiles ?? DEFAULT_MAX_UNTRACKED_FILES
  const maxUntrackedTotalChars = options.maxUntrackedTotalChars ?? DEFAULT_MAX_UNTRACKED_TOTAL_CHARS

  const lexicalAllowedRoots = [options.workspacePath]
  if (options.sharedDir !== undefined && options.sharedDir.length > 0) {
    lexicalAllowedRoots.push(options.sharedDir)
  }

  const workspaceRealRoot = await resolveRealRoot(options.workspacePath)
  const sharedRealRoot =
    options.sharedDir !== undefined && options.sharedDir.length > 0
      ? await resolveRealRoot(options.sharedDir)
      : null
  const realAllowedRoots: string[] = []
  if (workspaceRealRoot !== null) {
    realAllowedRoots.push(workspaceRealRoot)
  }
  if (sharedRealRoot !== null) {
    realAllowedRoots.push(sharedRealRoot)
  }

  let diff: string | null = null
  let statusSummary: string | null = null
  const untrackedFiles: WorkspaceArtifactEvidence[] = []

  const gitOptions: RunGitReadonlyOptions =
    options.signal !== undefined ? { signal: options.signal } : {}

  if (options.diffOverride !== undefined) {
    diff =
      options.diffOverride !== null && options.diffOverride.trim().length > 0
        ? truncateText(options.diffOverride, maxDiffChars)
        : null
  } else if (options.mode === 'repo') {
    const status = await runGitReadonly(
      options.workspacePath,
      ['status', '--short', '--', '.', SPRAWL_EXCLUDE_PATHSPEC],
      gitOptions,
    )
    statusSummary = status !== null && status.trim().length > 0 ? truncateText(status, 4_000) : null

    if (!options.signal?.aborted) {
      let rawDiff: string | null
      if (
        options.baseCommit !== undefined &&
        options.baseCommit !== null &&
        options.baseCommit.length > 0
      ) {
        rawDiff = await runGitReadonly(
          options.workspacePath,
          ['diff', '--stat', '--patch', options.baseCommit, '--', '.', SPRAWL_EXCLUDE_PATHSPEC],
          gitOptions,
        )
      } else {
        rawDiff = await runGitReadonly(
          options.workspacePath,
          ['diff', '--stat', '--patch', 'HEAD', '--', '.', SPRAWL_EXCLUDE_PATHSPEC],
          gitOptions,
        )
        if (rawDiff === null && !options.signal?.aborted) {
          // Handle unborn repositories (no HEAD commit yet) by inspecting staged changes.
          rawDiff = await runGitReadonly(
            options.workspacePath,
            ['diff', '--stat', '--patch', '--cached', '--', '.', SPRAWL_EXCLUDE_PATHSPEC],
            gitOptions,
          )
        }
      }
      if (rawDiff !== null && rawDiff.trim().length > 0) {
        diff = truncateText(rawDiff, maxDiffChars)
      }
    }

    if (!options.signal?.aborted) {
      const rawUntracked = await runGitReadonly(
        options.workspacePath,
        ['ls-files', '--others', '--exclude-standard', '-z', '--', '.', SPRAWL_EXCLUDE_PATHSPEC],
        { ...gitOptions, trimEnd: false },
      )
      if (rawUntracked !== null && rawUntracked.length > 0) {
        const paths = rawUntracked.split('\0').filter((entry) => entry.length > 0)
        const capped = paths.slice(0, Math.max(0, maxUntrackedFiles))
        let remainingChars = Math.max(0, maxUntrackedTotalChars)
        const repoRealRoots = workspaceRealRoot !== null ? [workspaceRealRoot] : []

        for (const relPath of capped) {
          if (options.signal?.aborted) {
            break
          }
          const resolvedPath = path.resolve(options.workspacePath, relPath)
          if (remainingChars <= 0) {
            untrackedFiles.push({
              path: relPath,
              exists: true,
              preview: null,
              note: 'Untracked file omitted from preview (evidence budget reached)',
            })
            continue
          }
          const entry = await readContainedFileEvidence({
            displayPath: relPath,
            resolvedPath,
            lexicalAllowedRoots: [options.workspacePath],
            realAllowedRoots: repoRealRoots,
            maxChars: Math.min(maxArtifactChars, remainingChars),
            missingNote: 'Untracked file is no longer present in workspace',
          })
          if (entry.preview !== null) {
            remainingChars = Math.max(0, remainingChars - entry.preview.length)
          }
          untrackedFiles.push(entry)
        }

        const omittedCount = paths.length - capped.length
        if (omittedCount > 0) {
          untrackedFiles.push({
            path: `(${String(omittedCount)} additional untracked file${omittedCount === 1 ? '' : 's'})`,
            exists: true,
            preview: null,
            note: 'Untracked file list truncated',
          })
        }
      }
    }
  }

  const artifacts: WorkspaceArtifactEvidence[] = []
  for (const declared of options.artifacts) {
    if (options.signal?.aborted) {
      break
    }
    const resolvedPath = path.isAbsolute(declared)
      ? path.resolve(declared)
      : path.resolve(options.workspacePath, declared)
    artifacts.push(
      await readContainedFileEvidence({
        displayPath: declared,
        resolvedPath,
        lexicalAllowedRoots,
        realAllowedRoots,
        maxChars: maxArtifactChars,
        missingNote: 'Declared artifact file does not exist in workspace',
      }),
    )
  }

  return { diff, statusSummary, artifacts, untrackedFiles }
}

export function collectDeadEndMessages(
  store: SprawlStore,
  runId: string,
  limit = DEFAULT_CRITIC_DEAD_ENDS_LIMIT,
): string[] {
  const channel = store.getChannelByName(runId, DEFAULT_CHANNEL_NAMES.deadEnds)
  if (!channel) {
    return []
  }

  const rows = store.db
    .prepare(
      `SELECT sender_label, body
       FROM messages
       WHERE run_id = ? AND channel_id = ?
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(runId, channel.id, Math.max(1, limit))

  return rows
    .toReversed()
    .map((row) => {
      const sender = typeof row['sender_label'] === 'string' ? row['sender_label'] : 'unknown'
      const body = typeof row['body'] === 'string' ? row['body'] : ''
      return `[${sender}] ${body}`
    })
    .filter((entry) => entry.trim().length > 0)
}

function parseRunStatus(value: unknown): RunRecord['status'] | null {
  return RUN_STATUSES.find((status) => status === value) ?? null
}

function readOptionalNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readOptionalNonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * Resolves the active follow-up prompt context for a run from the latest `follow_up_started`
 * event or persisted `run.config.activeFollowUp`, returning `null` for non-follow-up runs.
 * Never mixes metadata fields across distinct follow-up waves, and prefers persisted
 * `run.config.activeFollowUp` when `afterEventId` proves it was written after the latest
 * recorded `follow_up_started` event (crash window before follow-up activation).
 */
export function resolveActiveFollowUpContext(
  store: SprawlStore,
  run: RunRecord,
): CriticFollowUpContext | null {
  const persistedRaw = isRecord(run.config['activeFollowUp']) ? run.config['activeFollowUp'] : null
  const persistedMessage =
    persistedRaw !== null ? readOptionalNonEmptyString(persistedRaw['message']) : null
  const persistedStatus =
    persistedRaw !== null ? parseRunStatus(persistedRaw['previousStatus']) : null
  const persistedWinnerId =
    persistedRaw !== null
      ? readOptionalNonEmptyString(persistedRaw['previousWinnerProposalId'])
      : null
  const persistedWinnerSummary =
    persistedRaw !== null ? readOptionalNonEmptyString(persistedRaw['previousWinnerSummary']) : null
  const persistedAfterEventId =
    persistedRaw !== null ? readOptionalNonNegativeInt(persistedRaw['afterEventId']) : null

  const buildPersistedContext = (): CriticFollowUpContext | null => {
    if (persistedMessage === null) {
      return null
    }
    const resolvedSummary =
      persistedWinnerSummary ??
      (persistedWinnerId !== null ? (store.getProposal(persistedWinnerId)?.summary ?? null) : null)
    return {
      message: persistedMessage,
      previousStatus: persistedStatus,
      previousWinnerProposalId: persistedWinnerId,
      previousWinnerSummary: resolvedSummary,
    }
  }

  const followUpEvents = store.listEvents(run.id, { kind: 'follow_up_started' })
  const latestEvent = followUpEvents[followUpEvents.length - 1]

  if (
    persistedMessage !== null &&
    persistedAfterEventId !== null &&
    (latestEvent === undefined || latestEvent.id <= persistedAfterEventId)
  ) {
    return buildPersistedContext()
  }

  if (latestEvent !== undefined) {
    const eventMessage = readOptionalNonEmptyString(latestEvent.payload['message'])
    if (eventMessage !== null) {
      const sameWave = persistedMessage !== null && eventMessage === persistedMessage
      const eventStatus = Object.hasOwn(latestEvent.payload, 'previousStatus')
        ? parseRunStatus(latestEvent.payload['previousStatus'])
        : sameWave
          ? persistedStatus
          : null
      const eventWinnerId = Object.hasOwn(latestEvent.payload, 'previousWinnerProposalId')
        ? readOptionalNonEmptyString(latestEvent.payload['previousWinnerProposalId'])
        : sameWave
          ? persistedWinnerId
          : null
      const rawEventSummary = Object.hasOwn(latestEvent.payload, 'previousWinnerSummary')
        ? readOptionalNonEmptyString(latestEvent.payload['previousWinnerSummary'])
        : sameWave && eventWinnerId === persistedWinnerId
          ? persistedWinnerSummary
          : null
      const eventWinnerSummary =
        rawEventSummary ??
        (eventWinnerId !== null ? (store.getProposal(eventWinnerId)?.summary ?? null) : null)

      return {
        message: eventMessage,
        previousStatus: eventStatus,
        previousWinnerProposalId: eventWinnerId,
        previousWinnerSummary: eventWinnerSummary,
      }
    }
  }

  return buildPersistedContext()
}

export interface BuildCriticSystemPromptOptions {
  readonly isFollowUp?: boolean
}

export function buildCriticSystemPrompt(options: BuildCriticSystemPromptOptions = {}): string {
  const objectiveRules =
    options.isFollowUp === true
      ? [
          'This run is currently in a **user follow-up turn**.',
          'Evaluate the candidate proposal primarily against the **Active Follow-Up Request**, treating the Original Run Prompt and Prior Run Context strictly as background context.',
          'DO NOT reject an accurate, well-grounded answer to a diagnostic question, failure explanation, status check, summary, or scope-narrowed follow-up (e.g., "why fail?", "summarize X", "just fix Y") merely because it did not re-solve or complete the entire original run prompt.',
          'Approve when the proposal accurately and completely satisfies the Active Follow-Up Request without material gaps or fabricated claims.',
          'Reject whenever the proposal fails to answer or execute the Active Follow-Up Request accurately, contradicts run/workspace evidence, or introduces concrete defects into requested follow-up changes.',
        ]
      : [
          'Approve ONLY if the evidence clearly demonstrates that the solution genuinely addresses the problem statement without material gaps.',
          'Reject whenever you find concrete defects, missing evidence, or unresolved edge cases, and provide actionable critique so the proposing branch can fix the flaws.',
        ]

  return [
    'You are an independent Adversarial Critic evaluating a candidate solution in a sprawl run.',
    'You have NO prior conversation history with the proposing agent and must judge strictly on evidence.',
    'Your job is to actively stress-test the proposal: look for logical flaws, unverified claims, missing edge cases, regressions, incomplete deliverables, or repeated dead ends.',
    ...objectiveRules,
    '',
    'Respond with a single JSON object (inside a ```json code block or raw JSON) matching this exact schema:',
    '{',
    '  "verdict": "approved" | "rejected",',
    '  "critique": "Concise synthesis of your verification notes or concrete reasons for rejection",',
    '  "issues": ["Concrete flaw or gap 1", "..."],',
    '  "strengths": ["Verified strength 1", "..."],',
    '  "confidence": 0.0',
    '}',
    '',
    'Rules:',
    '- "verdict" MUST be either "approved" or "rejected".',
    '- For "rejected", "critique" or "issues" MUST be non-empty and concrete.',
    '- Do not fabricate verification results you did not observe.',
  ].join('\n')
}

export interface CriticPromptContext {
  readonly run: RunRecord
  readonly proposal: ProposalRecord
  readonly proposingAgent: AgentRecord
  readonly evidence: WorkspaceEvidence
  readonly deadEnds: readonly string[]
  readonly followUp?: CriticFollowUpContext | null
}

function formatEvidenceEntry(prefix: string, entry: WorkspaceArtifactEvidence): string {
  const header = `### ${prefix}: ${entry.path}${entry.note ? ` (${entry.note})` : ''}`
  if (!entry.exists) {
    return `${header}\n_Missing from workspace._`
  }
  if (entry.preview === null) {
    return header
  }
  return `${header}\n\`\`\`text\n${entry.preview}\n\`\`\``
}

export function buildCriticUserPrompt(context: CriticPromptContext): string {
  const sections: string[] = []
  const activeFollowUp =
    context.followUp !== undefined &&
    context.followUp !== null &&
    context.followUp.message.trim().length > 0
      ? context.followUp
      : null

  if (activeFollowUp !== null) {
    sections.push(
      [
        '## Active Follow-Up Request (Primary Objective)',
        activeFollowUp.message.trim(),
        '',
        '### Follow-Up Evaluation Scope',
        '- Evaluate the candidate proposal primarily against the **Active Follow-Up Request** above.',
        '- Treat the Original Run Prompt and Prior Run Context below strictly as background context.',
        '- **Do NOT reject** an accurate, grounded answer to a status check, failure explanation, summary, or narrowed follow-up (e.g., `"why fail?"`, `"summarize X"`, `"just fix Y"`) merely because it did not re-solve the entire original run prompt.',
        '- Reject only if the proposal fails to accurately satisfy the Active Follow-Up Request, fabricates evidence, contradicts run/workspace facts, or introduces concrete defects in requested follow-up changes.',
      ].join('\n'),
    )

    const priorLines: string[] = ['## Background Context: Original Run Prompt', context.run.prompt]
    const hasPriorStatus =
      activeFollowUp.previousStatus !== undefined && activeFollowUp.previousStatus !== null
    const hasPriorWinnerId =
      activeFollowUp.previousWinnerProposalId !== undefined &&
      activeFollowUp.previousWinnerProposalId !== null
    const priorWinnerSummary = activeFollowUp.previousWinnerSummary?.trim() ?? ''
    const hasPriorWinnerSummary = priorWinnerSummary.length > 0

    if (hasPriorStatus || hasPriorWinnerId || hasPriorWinnerSummary) {
      priorLines.push('', '### Prior Run Context')
      if (hasPriorStatus) {
        priorLines.push(`- Prior Run Status: ${activeFollowUp.previousStatus}`)
      }
      if (hasPriorWinnerId) {
        priorLines.push(`- Prior Winner Proposal ID: ${activeFollowUp.previousWinnerProposalId}`)
      }
      if (hasPriorWinnerSummary) {
        priorLines.push('', '#### Prior Winning Proposal Summary', priorWinnerSummary)
      }
    }
    sections.push(priorLines.join('\n'))
  } else {
    sections.push('## Problem Statement\n' + context.run.prompt)
  }

  sections.push(
    [
      '## Candidate Proposal',
      `- Proposal ID: ${context.proposal.id}`,
      `- Proposing Agent: ${context.proposingAgent.id} (profile: ${context.proposingAgent.profileName}, harness: ${context.proposingAgent.harness})`,
      `- Mode: ${context.run.mode}`,
      `- Branch Hypothesis: ${context.proposingAgent.hypothesis}`,
      `- Branch Angle: ${context.proposingAgent.angle}`,
      '',
      '### Proposal Summary',
      context.proposal.summary,
    ].join('\n'),
  )

  if (context.evidence.statusSummary !== null) {
    sections.push('## Workspace Git Status\n```text\n' + context.evidence.statusSummary + '\n```')
  }

  if (context.evidence.diff !== null) {
    sections.push('## Workspace Diff\n```diff\n' + context.evidence.diff + '\n```')
  }

  if (context.evidence.artifacts.length > 0) {
    const artifactBlocks = context.evidence.artifacts.map((artifact) =>
      formatEvidenceEntry('Artifact', artifact),
    )
    sections.push('## Declared Artifacts\n' + artifactBlocks.join('\n\n'))
  }

  const declaredArtifactPaths = new Set(context.evidence.artifacts.map((artifact) => artifact.path))
  const extraUntracked = (context.evidence.untrackedFiles ?? []).filter(
    (entry) => !declaredArtifactPaths.has(entry.path),
  )
  if (extraUntracked.length > 0) {
    const untrackedBlocks = extraUntracked.map((entry) => formatEvidenceEntry('Untracked', entry))
    sections.push('## Untracked Workspace Files\n' + untrackedBlocks.join('\n\n'))
  }

  if (
    context.evidence.diff === null &&
    context.evidence.artifacts.length === 0 &&
    (context.evidence.untrackedFiles ?? []).length === 0
  ) {
    sections.push(
      activeFollowUp !== null
        ? '## Workspace Evidence\nNo git diff or declared artifact files were provided. For direct Q&A, diagnostic, status, or explanation follow-ups this is expected when no file edits were requested; verify factual claims against the run record or workspace if tools are available, and challenge unverified claims.'
        : '## Workspace Evidence\nNo git diff or declared artifact files were provided. Inspect the workspace directly if tools are available, or challenge unverified claims.',
    )
  }

  if (context.deadEnds.length > 0) {
    sections.push(
      '## Known Dead Ends (`#dead-ends`)\n' +
        context.deadEnds.map((item) => `- ${item}`).join('\n'),
    )
  } else {
    sections.push('## Known Dead Ends (`#dead-ends`)\nNone recorded yet.')
  }

  sections.push(
    '## Required Output\nReturn your final Adversarial Critic verdict as a single JSON object with keys: `verdict` (`"approved"` or `"rejected"`), `critique`, `issues`, `strengths`, and `confidence`.',
  )

  return sections.join('\n\n')
}

export function buildCriticFormatRepairPrompt(previousError: string): string {
  return [
    `Your previous response could not be parsed as a valid Critic verdict (${previousError}).`,
    'Reply ONLY with a single valid JSON object matching:',
    '{"verdict": "approved" | "rejected", "critique": "<concrete findings>", "issues": ["..."], "strengths": ["..."], "confidence": 0.0}',
  ].join('\n')
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  const items: string[] = []
  for (const entry of value) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim()
      if (trimmed.length > 0) {
        items.push(trimmed)
      }
    }
  }
  return items
}

function validateVerdictCandidate(candidate: unknown): CriticVerdictParseResult {
  if (!isRecord(candidate)) {
    return { ok: false, error: 'Verdict JSON must be an object' }
  }

  const rawVerdict = candidate['verdict']
  if (typeof rawVerdict !== 'string') {
    return { ok: false, error: 'Missing string "verdict" field ("approved" or "rejected")' }
  }

  const normalizedVerdict = rawVerdict.trim().toLowerCase()
  if (normalizedVerdict !== 'approved' && normalizedVerdict !== 'rejected') {
    return {
      ok: false,
      error: `Invalid verdict "${rawVerdict}"; expected "approved" or "rejected"`,
    }
  }

  const issues = normalizeStringList(candidate['issues'])
  const strengths = normalizeStringList(candidate['strengths'])

  const rawCritique =
    candidate['critique'] ?? candidate['feedback'] ?? candidate['reason'] ?? candidate['summary']
  let critique = typeof rawCritique === 'string' ? rawCritique.trim() : ''

  if (critique.length === 0 && issues.length > 0) {
    critique = issues.join('; ')
  }

  if (normalizedVerdict === 'rejected' && critique.length === 0) {
    return {
      ok: false,
      error: 'Rejected critic verdict must include a non-empty "critique" or "issues" list',
    }
  }

  if (critique.length === 0) {
    critique =
      strengths.length > 0 ? `Approved: ${strengths.join('; ')}` : 'Approved by Adversarial Critic.'
  }

  const rawConfidence = candidate['confidence']
  let confidence: number | null = null
  if (typeof rawConfidence === 'number' && Number.isFinite(rawConfidence)) {
    confidence = Math.min(1, Math.max(0, rawConfidence))
  }

  const value: ParsedCriticVerdict = {
    verdict: normalizedVerdict,
    critique,
    issues,
    strengths,
    confidence,
  }
  return { ok: true, value }
}

function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (depth === 0) {
      if (ch === '{') {
        start = i
        depth = 1
        inString = false
        escaped = false
      }
      continue
    }

    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0 && start !== -1) {
        results.push(text.slice(start, i + 1))
        start = -1
      }
    }
  }

  return results
}

function tryParseVerdictCandidates(
  candidates: readonly string[],
  previousError: string | null,
): { readonly parsed: CriticVerdictParseResult | null; readonly lastError: string | null } {
  let lastError = previousError
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i]
    if (candidate === undefined) {
      continue
    }
    try {
      const parsed: unknown = JSON.parse(candidate)
      const validated = validateVerdictCandidate(parsed)
      if (validated.ok) {
        return { parsed: validated, lastError }
      }
      lastError = validated.error
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  return { parsed: null, lastError }
}

export function parseCriticVerdict(rawText: string): CriticVerdictParseResult {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) {
    return { ok: false, error: 'Critic produced an empty response' }
  }

  // 1. Try direct JSON response first.
  if (trimmed.startsWith('{')) {
    const direct = tryParseVerdictCandidates([trimmed], null)
    if (direct.parsed !== null) {
      return direct.parsed
    }
  }

  // 2. Try fenced code blocks from last to first (agents often reason before final JSON).
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi
  const fencedBlocks: string[] = []
  let match = fenceRegex.exec(trimmed)
  while (match !== null) {
    const block = match[1]?.trim()
    if (block !== undefined && block.length > 0) {
      fencedBlocks.push(block)
    }
    match = fenceRegex.exec(trimmed)
  }

  const fromFences = tryParseVerdictCandidates(fencedBlocks, null)
  if (fromFences.parsed !== null) {
    return fromFences.parsed
  }

  // 3. Scan balanced JSON objects in the response from last to first.
  const objects = extractBalancedJsonObjects(trimmed)
  const fromBalanced = tryParseVerdictCandidates(objects, fromFences.lastError)
  if (fromBalanced.parsed !== null) {
    return fromBalanced.parsed
  }

  return {
    ok: false,
    error:
      fromBalanced.lastError !== null
        ? `Critic response did not contain a valid verdict JSON object: ${fromBalanced.lastError}`
        : 'Critic response did not contain a valid verdict JSON object',
  }
}

export function formatCriticFeedback(parsed: ParsedCriticVerdict): string {
  const lines: string[] = [parsed.critique]

  if (parsed.issues.length > 0) {
    lines.push('', 'Issues:')
    for (const issue of parsed.issues) {
      lines.push(`- ${issue}`)
    }
  }

  if (parsed.strengths.length > 0) {
    lines.push('', 'Strengths:')
    for (const strength of parsed.strengths) {
      lines.push(`- ${strength}`)
    }
  }

  return lines.join('\n')
}

export function formatProposerCritiqueWakeMessage(
  proposal: ProposalRecord,
  criticAgent: AgentRecord,
  parsed: ParsedCriticVerdict,
): string {
  return [
    `Adversarial Critic (${criticAgent.profileName}/${criticAgent.harness}) REJECTED proposal ${proposal.id}.`,
    '',
    formatCriticFeedback(parsed),
    '',
    'Address these concrete flaws, discuss with siblings if helpful, or call spawn_children to explore deeper before proposing again.',
  ].join('\n')
}
