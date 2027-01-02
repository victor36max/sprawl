import { summarizeErrorMessage } from '@/adapters/error-summary'
import {
  HUMAN_TREE_NUDGE_EVENT_KIND,
  HUMAN_WHITEBOARD_NOTE_EVENT_KIND,
  type HumanTreeNudgeAction,
} from '@/orchestrator/whiteboard'
import {
  extractFalsificationVerdict,
  parseDeadEndMetadata,
  TERMINAL_AGENT_STATUSES,
  type AgentRecord,
  type EventRecord,
  type MessageRecord,
  type SprawlStore,
} from '@/store/index'
import {
  buildHumanTreeNudgeChatMessage,
  collapseStoryBeatText,
  formatHumanTreeNudgeBeat,
  formatHumanWhiteboardBeat,
  STORY_BEAT_GLYPHS,
  type ChannelMessageView,
  type ComposerWhiteboardCommand,
  type HumanDeliveryBadge,
  type HumanTreeNudgePayload,
  type StoryBeatView,
} from '@/tui/index'

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : []
}

function readShortClockTime(isoTimestamp: string): string | undefined {
  const match = /T(\d{2}:\d{2})/.exec(isoTimestamp)
  return match?.[1]
}

function formatAge(isoTimestamp: string, nowMs: number): string {
  const parsed = Date.parse(isoTimestamp)
  if (Number.isNaN(parsed)) {
    return '0s ago'
  }
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1_000))
  if (diffSec < 60) {
    return `${String(diffSec)}s ago`
  }
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) {
    return `${String(diffMin)}m ago`
  }
  return `${String(Math.floor(diffMin / 60))}h ago`
}

interface SpawnedAgentMeta {
  readonly harness?: string
  readonly specialization?: string
  readonly challengeAgentId?: string
}

function buildSpawnedMetaIndex(
  events: readonly EventRecord[],
  workerById: ReadonlyMap<string, AgentRecord>,
): Map<string, SpawnedAgentMeta> {
  const index = new Map<string, SpawnedAgentMeta>()
  for (const [id, worker] of workerById) {
    index.set(id, {
      harness: worker.harness,
      ...(worker.specialization !== null ? { specialization: worker.specialization } : {}),
    })
  }
  for (const event of events) {
    if (event.kind !== 'agent_spawned') {
      continue
    }
    const agentId =
      typeof event.payload['agentId'] === 'string' ? event.payload['agentId'] : event.agentId
    if (!agentId) {
      continue
    }
    const existing = index.get(agentId)
    const harness =
      typeof event.payload['harness'] === 'string' ? event.payload['harness'] : existing?.harness
    const specialization =
      typeof event.payload['specialization'] === 'string'
        ? event.payload['specialization']
        : existing?.specialization
    const challengeAgentId =
      typeof event.payload['challengeAgentId'] === 'string'
        ? event.payload['challengeAgentId']
        : existing?.challengeAgentId
    index.set(agentId, {
      ...(harness !== undefined ? { harness } : {}),
      ...(specialization !== undefined ? { specialization } : {}),
      ...(challengeAgentId !== undefined ? { challengeAgentId } : {}),
    })
  }
  return index
}

function formatChildWithHarness(id: string, meta: SpawnedAgentMeta | undefined): string {
  return meta?.harness ? `${id} [${meta.harness}]` : id
}

function makeStoryBeatMessage(params: {
  readonly id: number
  readonly agentId: string | null
  readonly senderLabel: string
  readonly createdAt: string
  readonly nowMs: number
  readonly beat: StoryBeatView
}): ChannelMessageView {
  const clockTime = readShortClockTime(params.createdAt)
  return {
    id: params.id,
    channelKind: 'scoped',
    agentId: params.agentId,
    senderLabel: params.senderLabel,
    chatKind: 'milestone',
    body: params.beat.text,
    storyBeat: params.beat,
    createdAt: params.createdAt,
    ageLabel: formatAge(params.createdAt, params.nowMs),
    ...(clockTime !== undefined ? { clockTime } : {}),
  }
}

function isHumanTreeNudgeAction(value: unknown): value is HumanTreeNudgeAction {
  return (
    value === 'prune' ||
    value === 'verify' ||
    value === 'focus' ||
    value === 'challenge' ||
    value === 'favor'
  )
}

function stripVerdictTagPrefix(body: string): string {
  return body.replace(
    /^\s*\[Falsification\s+Verdict:\s*(?:FALSIFIED|SURVIVED|INCONCLUSIVE)\]\s*/i,
    '',
  )
}

/**
 * Projects **only the 6 high-signal turning points** from persisted SQLite events
 * and `#findings` / `#dead-ends` boards into quiet 1-line clickable `[1] Chat`
 * story-rail beats:
 *  1. Cohort spawned (`a0 fanned out a1 [claude], a2 [codex], a3 [pi]`)
 *  2. `#dead-ends` logged (agent or `you`)
 *  3. `Falsifier` dispatched or structured verdict returned (`FALSIFIED` / `SURVIVED` / `INCONCLUSIVE`)
 *  4. Human whiteboard notes (`/dead-end`, `/finding`) and tree nudges (`p`/`v`/`f`)
 *  5. `Elite` recorded or cross-branch `Composed` cherry-pick
 *  6. Cohort phase shift / deliverable promoted
 */
export function projectStoryBeatMessages(params: {
  readonly store: SprawlStore
  readonly runId: string
  readonly workerById: ReadonlyMap<string, AgentRecord>
  readonly rawFindingMessages: readonly MessageRecord[]
  readonly rawDeadEndMessages: readonly MessageRecord[]
  readonly nowMs: number
}): ChannelMessageView[] {
  const { store, runId, workerById, rawFindingMessages, rawDeadEndMessages, nowMs } = params
  const events = store.listEvents(runId)
  const spawnedMeta = buildSpawnedMetaIndex(events, workerById)

  const beats: ChannelMessageView[] = []
  const handledDeadEndMessageIds = new Set<number>()
  const handledFindingMessageIds = new Set<number>()
  const emittedFalsifierVerdictKeys = new Set<string>()
  const cohortsByParent = new Map<string, string[][]>()
  const completedAgentIdsSeen = new Set<string>()
  const settledCohorts = new Set<string>()
  let leadCohortCount = 0

  for (const event of events) {
    const baseSyntheticId = -(1_000_000 + event.id * 4)

    // 1 & 3 & 6: Cohort spawned / Falsifier dispatched / Synthesizer phase shift
    if (event.kind === 'children_spawned') {
      const parentId =
        typeof event.payload['parentId'] === 'string'
          ? event.payload['parentId']
          : (event.agentId ?? 'a0')
      const childIds = readStringArray(event.payload['childIds'])
      if (childIds.length === 0) {
        continue
      }

      const falsifierIds: string[] = []
      const otherIds: string[] = []
      for (const childId of childIds) {
        if (spawnedMeta.get(childId)?.specialization === 'falsifier') {
          falsifierIds.push(childId)
        } else {
          otherIds.push(childId)
        }
      }

      if (otherIds.length > 0) {
        const list = cohortsByParent.get(parentId) ?? []
        list.push(otherIds)
        cohortsByParent.set(parentId, list)

        const formattedChildren = otherIds
          .map((id) => formatChildWithHarness(id, spawnedMeta.get(id)))
          .join(', ')
        const firstChild = otherIds[0]
        const allSynthesizers = otherIds.every(
          (id) => spawnedMeta.get(id)?.specialization === 'synthesizer',
        )

        if (allSynthesizers) {
          beats.push(
            makeStoryBeatMessage({
              id: baseSyntheticId,
              agentId: parentId,
              senderLabel: 'system',
              createdAt: event.createdAt,
              nowMs,
              beat: {
                kind: 'phase_or_deliverable',
                glyph: STORY_BEAT_GLYPHS.phase_or_deliverable,
                text: `Phase shift · synthesizing via ${formattedChildren}`,
                coalesceKey: `phase:synth:${formattedChildren.toLowerCase()}`,
                ...(firstChild !== undefined
                  ? { target: { kind: 'agent', agentId: firstChild } }
                  : {}),
              },
            }),
          )
        } else {
          if (parentId === 'a0') {
            leadCohortCount += 1
          }
          const cohortPrefix =
            parentId === 'a0' && leadCohortCount > 1 ? `Cohort ${String(leadCohortCount)} · ` : ''
          beats.push(
            makeStoryBeatMessage({
              id: baseSyntheticId,
              agentId: parentId,
              senderLabel: 'system',
              createdAt: event.createdAt,
              nowMs,
              beat: {
                kind: 'cohort_spawned',
                glyph: STORY_BEAT_GLYPHS.cohort_spawned,
                text: `${cohortPrefix}${parentId} fanned out ${formattedChildren}`,
                coalesceKey: `cohort:${parentId}:${otherIds.join(',')}`,
                ...(firstChild !== undefined
                  ? { target: { kind: 'agent', agentId: firstChild } }
                  : {}),
              },
            }),
          )
        }
      }

      for (let idx = 0; idx < falsifierIds.length; idx += 1) {
        const falsifierId = falsifierIds[idx]
        if (!falsifierId) {
          continue
        }
        const meta = spawnedMeta.get(falsifierId)
        const challengeSuffix =
          meta?.challengeAgentId !== undefined ? ` vs ${meta.challengeAgentId}` : ''
        const label = formatChildWithHarness(falsifierId, meta)
        beats.push(
          makeStoryBeatMessage({
            id: baseSyntheticId - (idx + 1),
            agentId: falsifierId,
            senderLabel: 'system',
            createdAt: event.createdAt,
            nowMs,
            beat: {
              kind: 'falsifier_event',
              glyph: STORY_BEAT_GLYPHS.falsifier_event,
              text: `${parentId} dispatched falsifier ${label}${challengeSuffix}`,
              coalesceKey: `falsifier:dispatch:${falsifierId}`,
              target: { kind: 'agent', agentId: falsifierId },
            },
          }),
        )
      }
      continue
    }

    // 4: Human whiteboard notes (/dead-end, /finding)
    if (event.kind === HUMAN_WHITEBOARD_NOTE_EVENT_KIND) {
      const noteKind =
        event.payload['noteKind'] === 'dead_end'
          ? 'dead_end'
          : event.payload['noteKind'] === 'finding'
            ? 'finding'
            : null
      const body = typeof event.payload['body'] === 'string' ? event.payload['body'] : ''
      if (noteKind === null || body.trim().length === 0) {
        continue
      }
      const messageId =
        typeof event.payload['messageId'] === 'number' ? event.payload['messageId'] : undefined
      if (messageId !== undefined) {
        if (noteKind === 'dead_end') {
          handledDeadEndMessageIds.add(messageId)
        } else {
          handledFindingMessageIds.add(messageId)
        }
      }
      beats.push(
        makeStoryBeatMessage({
          id: baseSyntheticId,
          agentId: null,
          senderLabel: 'you',
          createdAt: event.createdAt,
          nowMs,
          beat: formatHumanWhiteboardBeat(noteKind, body),
        }),
      )
      continue
    }

    // 4: Human tree nudges (p / v / f)
    if (event.kind === HUMAN_TREE_NUDGE_EVENT_KIND) {
      const action = event.payload['action']
      const targetId =
        typeof event.payload['agentId'] === 'string' ? event.payload['agentId'] : event.agentId
      if (!isHumanTreeNudgeAction(action) || !targetId) {
        continue
      }
      const deadEndMessageId =
        typeof event.payload['deadEndMessageId'] === 'number'
          ? event.payload['deadEndMessageId']
          : undefined
      if (deadEndMessageId !== undefined) {
        handledDeadEndMessageIds.add(deadEndMessageId)
      }
      const detail =
        typeof event.payload['detail'] === 'string' ? event.payload['detail'] : undefined
      const loggedToDeadEnds =
        typeof event.payload['loggedToDeadEnds'] === 'boolean'
          ? event.payload['loggedToDeadEnds']
          : undefined
      beats.push(
        makeStoryBeatMessage({
          id: baseSyntheticId,
          agentId: targetId,
          senderLabel: 'you',
          createdAt: event.createdAt,
          nowMs,
          beat: formatHumanTreeNudgeBeat({
            action,
            agentId: targetId,
            ...(detail !== undefined ? { detail } : {}),
            ...(loggedToDeadEnds !== undefined ? { loggedToDeadEnds } : {}),
          }),
        }),
      )
      continue
    }

    // 5: Elite recorded
    if (event.kind === 'elite_recorded') {
      const targetAgentId =
        typeof event.payload['agentId'] === 'string' ? event.payload['agentId'] : event.agentId
      const niche = typeof event.payload['niche'] === 'string' ? event.payload['niche'].trim() : ''
      const score =
        typeof event.payload['score'] === 'number' && Number.isFinite(event.payload['score'])
          ? event.payload['score']
          : null
      if (!targetAgentId) {
        continue
      }
      const nichePart = niche.length > 0 ? ` [${niche}]` : ''
      const scorePart = score !== null ? ` · ${String(score)}` : ''
      beats.push(
        makeStoryBeatMessage({
          id: baseSyntheticId,
          agentId: targetAgentId,
          senderLabel: 'system',
          createdAt: event.createdAt,
          nowMs,
          beat: {
            kind: 'elite_or_composed',
            glyph: STORY_BEAT_GLYPHS.elite_or_composed,
            text: `Elite archived · ${targetAgentId}${nichePart}${scorePart}`,
            coalesceKey: `elite:${targetAgentId}:${niche.toLowerCase()}`,
            target: { kind: 'agent', agentId: targetAgentId },
          },
        }),
      )
      continue
    }

    // 5: Cross-branch Composed cherry-pick
    if (event.kind === 'branch_cherry_picked') {
      const sourceId =
        typeof event.payload['sourceAgentId'] === 'string' ? event.payload['sourceAgentId'] : null
      const targetId =
        typeof event.payload['targetAgentId'] === 'string'
          ? event.payload['targetAgentId']
          : (event.agentId ?? 'a0')
      if (!sourceId) {
        continue
      }
      const paths = readStringArray(event.payload['paths'])
      const filesPart =
        paths.length > 0
          ? ` (${String(paths.length)} ${paths.length === 1 ? 'file' : 'files'})`
          : ''
      beats.push(
        makeStoryBeatMessage({
          id: baseSyntheticId,
          agentId: sourceId,
          senderLabel: 'system',
          createdAt: event.createdAt,
          nowMs,
          beat: {
            kind: 'elite_or_composed',
            glyph: STORY_BEAT_GLYPHS.elite_or_composed,
            text: `Composed · ${targetId} ← ${sourceId}${filesPart}`,
            coalesceKey: `composed:${targetId}:${sourceId}`,
            target: { kind: 'agent', agentId: sourceId },
          },
        }),
      )
      continue
    }

    // 6: Deliverable promoted
    if (event.kind === 'deliverable_ready') {
      const proposalId =
        typeof event.payload['proposalId'] === 'string' ? event.payload['proposalId'] : undefined
      const sourceAgentId =
        typeof event.payload['sourceAgentId'] === 'string'
          ? event.payload['sourceAgentId'].trim()
          : ''
      const promotionTarget =
        typeof event.payload['promotionTarget'] === 'string'
          ? event.payload['promotionTarget'].trim()
          : ''
      const checkpointNumber =
        typeof event.payload['checkpointNumber'] === 'number'
          ? event.payload['checkpointNumber']
          : 1
      const label =
        checkpointNumber > 1
          ? `Deliverable #${String(checkpointNumber)} promoted`
          : 'Deliverable promoted'
      const detailParts: string[] = []
      if (sourceAgentId.length > 0) {
        detailParts.push(`from ${sourceAgentId}`)
      }
      if (promotionTarget.length > 0) {
        detailParts.push(promotionTarget)
      } else if (proposalId !== undefined) {
        detailParts.push(proposalId)
      }
      const detail = detailParts.join(' · ')
      beats.push(
        makeStoryBeatMessage({
          id: baseSyntheticId,
          agentId: event.agentId,
          senderLabel: 'system',
          createdAt: event.createdAt,
          nowMs,
          beat: {
            kind: 'phase_or_deliverable',
            glyph: STORY_BEAT_GLYPHS.phase_or_deliverable,
            text: detail.length > 0 ? `${label} · ${detail}` : label,
            coalesceKey: `deliverable:${proposalId ?? detail}`,
            target: { kind: 'tab', tab: 'result' },
          },
        }),
      )
      continue
    }

    // 6: Explicit cohort phase shift event
    if (event.kind === 'cohort_phase_shifted') {
      const summary =
        typeof event.payload['summary'] === 'string'
          ? collapseStoryBeatText(event.payload['summary'])
          : ''
      if (summary.length === 0) {
        continue
      }
      beats.push(
        makeStoryBeatMessage({
          id: baseSyntheticId,
          agentId: event.agentId,
          senderLabel: 'system',
          createdAt: event.createdAt,
          nowMs,
          beat: {
            kind: 'phase_or_deliverable',
            glyph: STORY_BEAT_GLYPHS.phase_or_deliverable,
            text: `Phase shift · ${summary}`,
            coalesceKey: `phase:${summary.toLowerCase()}`,
            target: { kind: 'tab', tab: 'findings' },
          },
        }),
      )
      continue
    }

    // 3 & 6: Branch completed — falsifier verdict or cohort settlement
    if (event.kind === 'branch_completed') {
      const targetId =
        typeof event.payload['targetAgentId'] === 'string'
          ? event.payload['targetAgentId']
          : (event.agentId ?? null)
      if (!targetId) {
        continue
      }
      const targetWorker = workerById.get(targetId)
      const isFalsifierBranch =
        spawnedMeta.get(targetId)?.specialization === 'falsifier' ||
        targetWorker?.specialization === 'falsifier' ||
        event.payload['falsification'] !== undefined ||
        event.payload['falsificationVerdict'] !== undefined
      const rawSummary =
        typeof event.payload['summary'] === 'string' ? event.payload['summary'] : ''
      const verdict = isFalsifierBranch
        ? extractFalsificationVerdict(rawSummary, event.payload)
        : undefined
      if (verdict !== undefined) {
        const key = `${targetId}:${verdict}`
        if (!emittedFalsifierVerdictKeys.has(key)) {
          emittedFalsifierVerdictKeys.add(key)
          const summary = collapseStoryBeatText(stripVerdictTagPrefix(rawSummary), 72)
          beats.push(
            makeStoryBeatMessage({
              id: baseSyntheticId,
              agentId: targetId,
              senderLabel: 'system',
              createdAt: event.createdAt,
              nowMs,
              beat: {
                kind: 'falsifier_event',
                glyph: STORY_BEAT_GLYPHS.falsifier_event,
                text:
                  summary.length > 0
                    ? `${targetId} falsifier · ${verdict} · ${summary}`
                    : `${targetId} falsifier · ${verdict}`,
                coalesceKey: `falsifier:verdict:${key}`,
                target: { kind: 'tab', tab: 'findings', agentId: targetId },
              },
            }),
          )
        }
        continue
      }
      if (isFalsifierBranch) {
        continue
      }

      // Emit a cohort phase shift beat only when the last active member of a cohort settles chronologically
      completedAgentIdsSeen.add(targetId)
      const parentId =
        typeof event.payload['parentAgentId'] === 'string'
          ? event.payload['parentAgentId']
          : (targetWorker?.parentId ?? 'a0')
      const parentCohorts = cohortsByParent.get(parentId)
      const matchingCohort = parentCohorts?.find((cohort) => cohort.includes(targetId))
      const cohortMembers = matchingCohort ?? [targetId]
      const knownCohortWorkers = cohortMembers
        .map((id) => workerById.get(id))
        .filter((worker): worker is AgentRecord => worker !== undefined)
      const cohortKey = `${parentId}:${knownCohortWorkers.map((w) => w.id).join(',')}`
      const allSettledNow =
        knownCohortWorkers.length > 0 &&
        !settledCohorts.has(cohortKey) &&
        knownCohortWorkers.every(
          (worker) =>
            completedAgentIdsSeen.has(worker.id) ||
            (worker.status !== 'completed' && TERMINAL_AGENT_STATUSES.has(worker.status)),
        )
      if (allSettledNow) {
        settledCohorts.add(cohortKey)
        const settledIds = knownCohortWorkers.map((worker) => worker.id)
        beats.push(
          makeStoryBeatMessage({
            id: baseSyntheticId,
            agentId: targetId,
            senderLabel: 'system',
            createdAt: event.createdAt,
            nowMs,
            beat: {
              kind: 'phase_or_deliverable',
              glyph: STORY_BEAT_GLYPHS.phase_or_deliverable,
              text: `Cohort settled · ${settledIds.join(', ')} complete`,
              coalesceKey: `cohort_settled:${cohortKey}`,
              target: { kind: 'tab', tab: 'findings', agentId: targetId },
            },
          }),
        )
      }
    }
  }

  // 2: `#dead-ends` logged (agent or `you`, deduplicated against human_whiteboard_note events)
  for (const msg of rawDeadEndMessages) {
    if (handledDeadEndMessageIds.has(msg.id)) {
      continue
    }
    const parsed = parseDeadEndMetadata(msg)
    const isHuman = parsed.source === 'human' || msg.senderLabel.toLowerCase() === 'you'
    if (isHuman) {
      beats.push(
        makeStoryBeatMessage({
          id: -(2_000_000 + msg.id),
          agentId: null,
          senderLabel: 'you',
          createdAt: msg.createdAt,
          nowMs,
          beat: formatHumanWhiteboardBeat('dead_end', parsed.rootCause || msg.body),
        }),
      )
      continue
    }
    const author = msg.senderAgentId ?? msg.senderLabel
    const excerpt = collapseStoryBeatText(parsed.hypothesis || parsed.rootCause || msg.body, 76)
    const text =
      excerpt.length > 0
        ? `${author} logged #dead-ends · ${excerpt}`
        : `${author} logged #dead-ends`
    beats.push(
      makeStoryBeatMessage({
        id: -(2_000_000 + msg.id),
        agentId: msg.senderAgentId,
        senderLabel: msg.senderLabel,
        createdAt: msg.createdAt,
        nowMs,
        beat: {
          kind: 'dead_end_logged',
          glyph: STORY_BEAT_GLYPHS.dead_end_logged,
          text,
          coalesceKey: `dead_end:${author.toLowerCase()}:${excerpt.toLowerCase()}`,
          target: {
            kind: 'tab',
            tab: 'dead-ends',
            ...(msg.senderAgentId !== null ? { agentId: msg.senderAgentId } : {}),
          },
        },
      }),
    )
  }

  // 3 & 4: `#findings` falsifier verdicts & direct human `#findings` notes
  for (const msg of rawFindingMessages) {
    if (handledFindingMessageIds.has(msg.id)) {
      continue
    }
    const meta = msg.metadata
    const isHumanFinding =
      meta?.['kind'] === 'human_finding' ||
      (msg.senderAgentId === null && msg.senderLabel.toLowerCase() === 'you')
    if (isHumanFinding) {
      beats.push(
        makeStoryBeatMessage({
          id: -(3_000_000 + msg.id),
          agentId: null,
          senderLabel: 'you',
          createdAt: msg.createdAt,
          nowMs,
          beat: formatHumanWhiteboardBeat('finding', msg.body),
        }),
      )
      continue
    }

    const sender = msg.senderAgentId !== null ? workerById.get(msg.senderAgentId) : undefined
    const isFalsifierSignal =
      sender?.specialization === 'falsifier' ||
      meta?.['specialization'] === 'falsifier' ||
      meta?.['falsification'] !== undefined ||
      meta?.['falsificationVerdict'] !== undefined
    if (!isFalsifierSignal) {
      continue
    }
    const verdict = extractFalsificationVerdict(msg.body, meta)
    if (verdict === undefined) {
      continue
    }
    const speaker = msg.senderAgentId ?? msg.senderLabel
    const verdictKey = `${speaker}:${verdict}`
    if (emittedFalsifierVerdictKeys.has(verdictKey)) {
      continue
    }
    emittedFalsifierVerdictKeys.add(verdictKey)
    const excerpt = collapseStoryBeatText(stripVerdictTagPrefix(msg.body), 72)
    beats.push(
      makeStoryBeatMessage({
        id: -(3_000_000 + msg.id),
        agentId: msg.senderAgentId,
        senderLabel: msg.senderLabel,
        createdAt: msg.createdAt,
        nowMs,
        beat: {
          kind: 'falsifier_event',
          glyph: STORY_BEAT_GLYPHS.falsifier_event,
          text:
            excerpt.length > 0
              ? `${speaker} falsifier · ${verdict} · ${excerpt}`
              : `${speaker} falsifier · ${verdict}`,
          coalesceKey: `falsifier:verdict:${verdictKey}`,
          target: {
            kind: 'tab',
            tab: 'findings',
            ...(msg.senderAgentId !== null ? { agentId: msg.senderAgentId } : {}),
          },
        },
      }),
    )
  }

  return beats
}

/**
 * Builds an immediate optimistic `[1] Chat` echo for either a regular human message
 * or a `/dead-end` / `/finding` whiteboard note before async orchestrator persistence completes.
 */
export function buildOptimisticHumanEchoMessage(params: {
  readonly id: number
  readonly targetAgentId: string | null
  readonly message: string
  readonly command?: ComposerWhiteboardCommand
  readonly deliveryStatus: HumanDeliveryBadge
  readonly isoNow: string
  readonly clockTime?: string
}): ChannelMessageView {
  if (params.command !== undefined) {
    const beat = formatHumanWhiteboardBeat(params.command, params.message)
    return {
      id: params.id,
      channelKind: params.command === 'dead_end' ? 'dead_ends' : 'findings',
      agentId: null,
      senderLabel: 'you',
      chatKind: 'milestone',
      body: params.message,
      storyBeat: beat,
      createdAt: params.isoNow,
      ageLabel: '0s ago',
      ...(params.clockTime !== undefined ? { clockTime: params.clockTime } : {}),
    }
  }
  return {
    id: params.id,
    channelKind: params.targetAgentId === null ? 'global' : 'scoped',
    agentId: null,
    senderLabel: 'human',
    chatKind: 'human',
    targetAgentId: params.targetAgentId,
    deliveryStatus: params.deliveryStatus,
    body: params.message,
    createdAt: params.isoNow,
    ageLabel: '0s ago',
    ...(params.clockTime !== undefined ? { clockTime: params.clockTime } : {}),
  }
}

/**
 * Builds an immediate optimistic `[1] Chat` story-rail beat for a human tree nudge
 * (`p` prune, `v` challenge, `f` favor) before async orchestrator persistence completes.
 */
export function buildOptimisticTreeNudgeEchoMessage(params: {
  readonly id: number
  readonly payload: HumanTreeNudgePayload
  readonly isoNow: string
  readonly clockTime?: string
}): ChannelMessageView {
  return buildHumanTreeNudgeChatMessage({
    id: params.id,
    payload: params.payload,
    createdAt: params.isoNow,
    ageLabel: '0s ago',
    ...(params.clockTime !== undefined ? { clockTime: params.clockTime } : {}),
  })
}

/**
 * Builds a local `[1] Chat` system error notice when a tree nudge (`p`/`v`/`f`) fails.
 */
export function buildTreeNudgeErrorNoticeMessage(params: {
  readonly id: number
  readonly action: 'prune' | 'challenge' | 'favor'
  readonly agentId: string
  readonly error: unknown
  readonly isoNow: string
  readonly clockTime?: string
}): ChannelMessageView {
  const raw = params.error instanceof Error ? params.error.message : String(params.error)
  return {
    id: params.id,
    channelKind: 'scoped',
    agentId: params.agentId,
    senderLabel: 'system',
    chatKind: 'milestone',
    body: `Could not ${params.action} ${params.agentId}: ${summarizeErrorMessage(raw)}`,
    createdAt: params.isoNow,
    ageLabel: '0s ago',
    ...(params.clockTime !== undefined ? { clockTime: params.clockTime } : {}),
  }
}

/**
 * Builds a local `[1] Chat` system error notice with the exact destination label
 * (`#dead-ends`, `#findings`, `#global`, `a0`, or `@aN`).
 */
export function buildChatErrorNoticeMessage(params: {
  readonly id: number
  readonly targetAgentId: string | null
  readonly error: unknown
  readonly command?: ComposerWhiteboardCommand
  readonly isoNow: string
  readonly clockTime?: string
}): ChannelMessageView {
  const raw = params.error instanceof Error ? params.error.message : String(params.error)
  const targetLabel =
    params.command === 'dead_end'
      ? '#dead-ends'
      : params.command === 'finding'
        ? '#findings'
        : params.targetAgentId === null
          ? '#global'
          : params.targetAgentId === 'a0'
            ? 'a0'
            : `@${params.targetAgentId}`
  const channelKind =
    params.command === 'dead_end'
      ? 'dead_ends'
      : params.command === 'finding'
        ? 'findings'
        : params.targetAgentId === null
          ? 'global'
          : 'scoped'
  return {
    id: params.id,
    channelKind,
    agentId: null,
    senderLabel: 'system',
    chatKind: 'milestone',
    body: `Could not send to ${targetLabel}: ${summarizeErrorMessage(raw)}`,
    createdAt: params.isoNow,
    ageLabel: '0s ago',
    ...(params.clockTime !== undefined ? { clockTime: params.clockTime } : {}),
  }
}
