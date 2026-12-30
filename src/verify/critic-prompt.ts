import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { spawnManagedProcess } from '@/adapters/process'
import {
  DEFAULT_CHANNEL_NAMES,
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
  type CriticVerdictParseResult,
  type ParsedCriticVerdict,
  type WorkspaceArtifactEvidence,
  type WorkspaceEvidence,
} from '@/verify/types'

const GIT_CAPTURE_TIMEOUT_MS = 10_000
const MAX_ARTIFACT_READ_BYTES = 65_536

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPathInsideRoot(candidatePath: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir)
  const resolvedCandidate = path.resolve(candidatePath)
  const rel = path.relative(resolvedRoot, resolvedCandidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

async function runGitReadonly(
  workspacePath: string,
  args: readonly string[],
): Promise<string | null> {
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
  managed.child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
  managed.child.stdin.end()

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    void managed.stop('SIGTERM', { graceMs: 500 })
  }, GIT_CAPTURE_TIMEOUT_MS)
  timer.unref()

  try {
    const info = await managed.exited
    if (timedOut || info.spawnError !== undefined || info.exitCode !== 0) {
      return null
    }
    return Buffer.concat(stdoutChunks).toString('utf8').trim()
  } finally {
    clearTimeout(timer)
    await managed.stop('SIGTERM', { graceMs: 500 })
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
}

export async function collectWorkspaceEvidence(
  options: CollectWorkspaceEvidenceOptions,
): Promise<WorkspaceEvidence> {
  const maxDiffChars = options.maxDiffChars ?? DEFAULT_CRITIC_DIFF_MAX_CHARS
  const maxArtifactChars = options.maxArtifactChars ?? DEFAULT_CRITIC_ARTIFACT_MAX_CHARS

  let diff: string | null = null
  let statusSummary: string | null = null

  if (options.diffOverride !== undefined) {
    diff =
      options.diffOverride !== null && options.diffOverride.trim().length > 0
        ? truncateText(options.diffOverride, maxDiffChars)
        : null
  } else if (options.mode === 'repo') {
    const status = await runGitReadonly(options.workspacePath, ['status', '--short'])
    statusSummary = status !== null && status.length > 0 ? truncateText(status, 4_000) : null

    const diffArgs =
      options.baseCommit !== undefined &&
      options.baseCommit !== null &&
      options.baseCommit.length > 0
        ? ['diff', '--stat', '--patch', options.baseCommit]
        : ['diff', '--stat', '--patch', 'HEAD']
    const rawDiff = await runGitReadonly(options.workspacePath, diffArgs)
    if (rawDiff !== null && rawDiff.length > 0) {
      diff = truncateText(rawDiff, maxDiffChars)
    }
  }

  const allowedRoots = [options.workspacePath]
  if (options.sharedDir !== undefined && options.sharedDir.length > 0) {
    allowedRoots.push(options.sharedDir)
  }

  const artifacts: WorkspaceArtifactEvidence[] = []
  for (const declared of options.artifacts) {
    const resolved = path.isAbsolute(declared)
      ? path.resolve(declared)
      : path.resolve(options.workspacePath, declared)

    const insideAllowed = allowedRoots.some((root) => isPathInsideRoot(resolved, root))
    if (!insideAllowed) {
      artifacts.push({
        path: declared,
        exists: false,
        preview: null,
        note: 'Skipped: path lies outside the isolated workspace and shared directory',
      })
      continue
    }

    try {
      const info = await stat(resolved)
      if (!info.isFile()) {
        artifacts.push({
          path: declared,
          exists: true,
          preview: null,
          note: info.isDirectory() ? 'Directory artifact' : 'Non-regular file artifact',
        })
        continue
      }

      const raw = await readFile(resolved)
      const slice =
        raw.length > MAX_ARTIFACT_READ_BYTES ? raw.subarray(0, MAX_ARTIFACT_READ_BYTES) : raw
      const isBinary = slice.includes(0)
      if (isBinary) {
        artifacts.push({
          path: declared,
          exists: true,
          preview: null,
          note: `Binary file (${String(info.size)} bytes)`,
        })
        continue
      }

      const text = slice.toString('utf8')
      artifacts.push({
        path: declared,
        exists: true,
        preview: truncateText(text, maxArtifactChars),
        ...(raw.length > MAX_ARTIFACT_READ_BYTES
          ? {
              note: `Previewed first ${String(MAX_ARTIFACT_READ_BYTES)} of ${String(info.size)} bytes`,
            }
          : {}),
      })
    } catch {
      artifacts.push({
        path: declared,
        exists: false,
        preview: null,
        note: 'Declared artifact file does not exist in workspace',
      })
    }
  }

  return { diff, statusSummary, artifacts }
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
      `SELECT sender_label, body, created_at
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

export function buildCriticSystemPrompt(): string {
  return [
    'You are an independent Adversarial Critic evaluating a candidate solution in a sprawl run.',
    'You have NO prior conversation history with the proposing agent and must judge strictly on evidence.',
    'Your job is to actively stress-test the proposal: look for logical flaws, unverified claims, missing edge cases, regressions, incomplete deliverables, or repeated dead ends.',
    'Approve ONLY if the evidence clearly demonstrates that the solution genuinely addresses the problem statement without material gaps.',
    'Reject whenever you find concrete defects, missing evidence, or unresolved edge cases, and provide actionable critique so the proposing branch can fix the flaws.',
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
}

export function buildCriticUserPrompt(context: CriticPromptContext): string {
  const sections: string[] = []

  sections.push('## Problem Statement\n' + context.run.prompt)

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
    const artifactBlocks = context.evidence.artifacts.map((artifact) => {
      const header = `### Artifact: ${artifact.path}${artifact.note ? ` (${artifact.note})` : ''}`
      if (!artifact.exists) {
        return `${header}\n_Missing from workspace._`
      }
      if (artifact.preview === null) {
        return header
      }
      return `${header}\n\`\`\`text\n${artifact.preview}\n\`\`\``
    })
    sections.push('## Declared Artifacts\n' + artifactBlocks.join('\n\n'))
  } else if (context.evidence.diff === null) {
    sections.push(
      '## Workspace Evidence\nNo git diff or declared artifact files were provided. Inspect the workspace directly if tools are available, or challenge unverified claims.',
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
      if (depth === 0) {
        start = i
      }
      depth += 1
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1
        if (depth === 0 && start !== -1) {
          results.push(text.slice(start, i + 1))
          start = -1
        }
      }
    }
  }

  return results
}

export function parseCriticVerdict(rawText: string): CriticVerdictParseResult {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) {
    return { ok: false, error: 'Critic produced an empty response' }
  }

  // 1. Try direct JSON response first.
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      const validated = validateVerdictCandidate(parsed)
      if (validated.ok) {
        return validated
      }
    } catch {
      // Fall through to fenced and balanced extraction.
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

  let lastError: string | null = null
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    const block = fencedBlocks[i]
    if (block === undefined) {
      continue
    }
    try {
      const parsed: unknown = JSON.parse(block)
      const validated = validateVerdictCandidate(parsed)
      if (validated.ok) {
        return validated
      }
      lastError = validated.error
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }

  // 3. Scan balanced JSON objects in the response from last to first.
  const objects = extractBalancedJsonObjects(trimmed)
  for (let i = objects.length - 1; i >= 0; i -= 1) {
    const candidate = objects[i]
    if (candidate === undefined) {
      continue
    }
    try {
      const parsed: unknown = JSON.parse(candidate)
      const validated = validateVerdictCandidate(parsed)
      if (validated.ok) {
        return validated
      }
      lastError = validated.error
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }

  return {
    ok: false,
    error:
      lastError !== null
        ? `Critic response did not contain a valid verdict JSON object: ${lastError}`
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
