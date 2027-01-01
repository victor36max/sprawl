import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { getAgent, listAgentsByRun } from '@/store/agent-repo'
import { withTransaction } from '@/store/database'
import {
  extractMessageWakeTargeting,
  findLeadAgentId,
  isAgentSubscribedToChannel,
} from '@/store/mentions'
import { mapChannelRow, mapMessageReadRow, mapMessageRow } from '@/store/row-mappers'
import {
  StoreNotFoundError,
  StoreValidationError,
  TERMINAL_AGENT_STATUSES,
  nowIso,
  type ChannelKind,
  type ChannelRecord,
  type Clock,
  type CreateChannelInput,
  type MessageReadRecord,
  type MessageRecord,
  type PostMessageInput,
  type ReadMessagesOptions,
  type ReadMessagesResult,
} from '@/store/types'

export function createChannel(
  db: DatabaseSync,
  input: CreateChannelInput,
  clock?: Clock,
): ChannelRecord {
  if (input.name.trim().length === 0) {
    throw new StoreValidationError('Channel name must be non-empty')
  }
  const id = input.id ?? randomUUID()
  if (id.trim().length === 0) {
    throw new StoreValidationError('Channel id must be non-empty')
  }

  return withTransaction(db, () => {
    const ownerAgentId = input.ownerAgentId ?? null
    if (ownerAgentId !== null) {
      const owner = getAgent(db, ownerAgentId)
      if (!owner) {
        throw new StoreNotFoundError(`Owner agent "${ownerAgentId}" not found`)
      }
      if (owner.runId !== input.runId) {
        throw new StoreValidationError(
          `Owner agent "${ownerAgentId}" does not belong to run "${input.runId}"`,
        )
      }
    }

    const createdAt = nowIso(clock)
    db.prepare(
      `INSERT INTO channels (id, run_id, kind, name, owner_agent_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, input.runId, input.kind, input.name, ownerAgentId, createdAt)

    const channel = getChannel(db, id)
    if (!channel) {
      throw new StoreNotFoundError(`Failed to load created channel "${id}"`)
    }
    return channel
  })
}

export function createScopedChannelForParent(
  db: DatabaseSync,
  runId: string,
  parentAgentId: string,
  name?: string,
  clock?: Clock,
): ChannelRecord {
  return createChannel(
    db,
    {
      runId,
      kind: 'scoped',
      name: name ?? `#cohort-${parentAgentId}`,
      ownerAgentId: parentAgentId,
    },
    clock,
  )
}

export function setChannelOwner(
  db: DatabaseSync,
  channelId: string,
  ownerAgentId: string | null,
): ChannelRecord {
  return withTransaction(db, () => {
    const channel = getChannel(db, channelId)
    if (!channel) {
      throw new StoreNotFoundError(`Channel "${channelId}" not found`)
    }
    if (ownerAgentId !== null) {
      const owner = getAgent(db, ownerAgentId)
      if (!owner) {
        throw new StoreNotFoundError(`Owner agent "${ownerAgentId}" not found`)
      }
      if (owner.runId !== channel.runId) {
        throw new StoreValidationError(
          `Owner agent "${ownerAgentId}" does not belong to run "${channel.runId}"`,
        )
      }
    }

    db.prepare('UPDATE channels SET owner_agent_id = ? WHERE id = ?').run(ownerAgentId, channelId)

    const updated = getChannel(db, channelId)
    if (!updated) {
      throw new StoreNotFoundError(`Channel "${channelId}" not found after update`)
    }
    return updated
  })
}

export function getChannel(db: DatabaseSync, channelId: string): ChannelRecord | null {
  const row = db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId)
  return row ? mapChannelRow(row) : null
}

export function getChannelByName(
  db: DatabaseSync,
  runId: string,
  name: string,
): ChannelRecord | null {
  const row = db.prepare('SELECT * FROM channels WHERE run_id = ? AND name = ?').get(runId, name)
  return row ? mapChannelRow(row) : null
}

export function getChannelsByRun(
  db: DatabaseSync,
  runId: string,
  kind?: ChannelKind,
): ChannelRecord[] {
  if (kind !== undefined) {
    return db
      .prepare(
        'SELECT * FROM channels WHERE run_id = ? AND kind = ? ORDER BY created_at ASC, id ASC',
      )
      .all(runId, kind)
      .map((row) => mapChannelRow(row))
  }
  return db
    .prepare('SELECT * FROM channels WHERE run_id = ? ORDER BY created_at ASC, id ASC')
    .all(runId)
    .map((row) => mapChannelRow(row))
}

export function getSubscribedChannelsForAgent(db: DatabaseSync, agentId: string): ChannelRecord[] {
  const agent = getAgent(db, agentId)
  if (!agent) {
    throw new StoreNotFoundError(`Agent "${agentId}" not found`)
  }

  const rows = db
    .prepare(
      `SELECT * FROM channels
       WHERE run_id = ?
         AND (
           kind IN ('findings', 'dead_ends', 'global')
           OR owner_agent_id = ?
           OR (? IS NOT NULL AND id = ?)
         )
       ORDER BY created_at ASC, id ASC`,
    )
    .all(agent.runId, agent.id, agent.scopedChannelId, agent.scopedChannelId)

  return rows.map((row) => mapChannelRow(row))
}

export function getMessageReadWatermark(
  db: DatabaseSync,
  agentId: string,
  channelId: string,
): number {
  const row = db
    .prepare('SELECT last_read_message_id FROM message_reads WHERE agent_id = ? AND channel_id = ?')
    .get(agentId, channelId)
  return row ? Number(row['last_read_message_id'] ?? 0) : 0
}

export function advanceMessageReadWatermark(
  db: DatabaseSync,
  agentId: string,
  channelId: string,
  lastReadMessageId: number,
): MessageReadRecord {
  if (!Number.isInteger(lastReadMessageId) || lastReadMessageId < 0) {
    throw new StoreValidationError(
      `lastReadMessageId must be a non-negative integer, received: ${String(lastReadMessageId)}`,
    )
  }

  return withTransaction(db, () => {
    db.prepare(
      `INSERT INTO message_reads (agent_id, channel_id, last_read_message_id)
       VALUES (?, ?, ?)
       ON CONFLICT(agent_id, channel_id) DO UPDATE SET
         last_read_message_id = MAX(message_reads.last_read_message_id, excluded.last_read_message_id)`,
    ).run(agentId, channelId, lastReadMessageId)

    const row = db
      .prepare('SELECT * FROM message_reads WHERE agent_id = ? AND channel_id = ?')
      .get(agentId, channelId)
    if (!row) {
      throw new StoreNotFoundError(
        `Failed to load message_reads row for agent "${agentId}" and channel "${channelId}"`,
      )
    }
    return mapMessageReadRow(row)
  })
}

export function postMessage(
  db: DatabaseSync,
  input: PostMessageInput,
  clock?: Clock,
): MessageRecord {
  if (input.senderLabel.trim().length === 0) {
    throw new StoreValidationError('senderLabel must be non-empty')
  }
  if (input.body.length === 0) {
    throw new StoreValidationError('Message body must be non-empty')
  }

  return withTransaction(db, () => {
    const channel = getChannel(db, input.channelId)
    if (!channel) {
      throw new StoreNotFoundError(`Channel "${input.channelId}" not found`)
    }
    if (channel.runId !== input.runId) {
      throw new StoreValidationError(
        `Channel "${input.channelId}" does not belong to run "${input.runId}"`,
      )
    }

    const senderAgentId = input.senderAgentId ?? null
    if (senderAgentId !== null) {
      const sender = getAgent(db, senderAgentId)
      if (!sender) {
        throw new StoreNotFoundError(`Sender agent "${senderAgentId}" not found`)
      }
      if (sender.runId !== input.runId) {
        throw new StoreValidationError(
          `Sender agent "${senderAgentId}" does not belong to run "${input.runId}"`,
        )
      }
    }

    const createdAt = nowIso(clock)
    const metadataJson =
      input.metadata === undefined || input.metadata === null
        ? null
        : JSON.stringify(input.metadata)

    const result = db
      .prepare(
        `INSERT INTO messages (
          run_id, channel_id, sender_agent_id, sender_label, body, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.channelId,
        senderAgentId,
        input.senderLabel,
        input.body,
        metadataJson,
        createdAt,
      )

    const insertedId = Number(result.lastInsertRowid)

    if (senderAgentId !== null && input.markReadForSender !== false) {
      const currentWatermark = getMessageReadWatermark(db, senderAgentId, input.channelId)
      const earlierUnreadFromOthers = db
        .prepare(
          `SELECT 1 AS has_unread
           FROM messages
           WHERE channel_id = ?
             AND id > ?
             AND id < ?
             AND (sender_agent_id IS NULL OR sender_agent_id != ?)
           LIMIT 1`,
        )
        .get(input.channelId, currentWatermark, insertedId, senderAgentId)

      if (!earlierUnreadFromOthers) {
        advanceMessageReadWatermark(db, senderAgentId, input.channelId, insertedId)
      }
    }

    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(insertedId)
    if (!row) {
      throw new StoreNotFoundError(`Failed to load inserted message ${String(insertedId)}`)
    }
    return mapMessageRow(row)
  })
}

function resolveTargetChannels(
  db: DatabaseSync,
  agentId: string,
  channelId?: string,
): ChannelRecord[] {
  const agent = getAgent(db, agentId)
  if (!agent) {
    throw new StoreNotFoundError(`Agent "${agentId}" not found`)
  }

  if (channelId !== undefined) {
    const channel = getChannel(db, channelId)
    if (!channel) {
      throw new StoreNotFoundError(`Channel "${channelId}" not found`)
    }
    if (channel.runId !== agent.runId) {
      throw new StoreValidationError(
        `Channel "${channelId}" does not belong to run "${agent.runId}"`,
      )
    }
    return [channel]
  }

  return getSubscribedChannelsForAgent(db, agentId)
}

export function countUnreadMessages(db: DatabaseSync, agentId: string, channelId?: string): number {
  const channels = resolveTargetChannels(db, agentId, channelId)
  if (channels.length === 0) {
    return 0
  }

  const channelIds = channels.map((channel) => channel.id)
  const placeholders = channelIds.map(() => '?').join(', ')
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM messages m
       LEFT JOIN message_reads mr
         ON mr.channel_id = m.channel_id AND mr.agent_id = ?
       WHERE m.channel_id IN (${placeholders})
         AND m.id > COALESCE(mr.last_read_message_id, 0)
         AND (m.sender_agent_id IS NULL OR m.sender_agent_id != ?)`,
    )
    .get(agentId, ...channelIds, agentId)

  return Number(row?.['count'] ?? 0)
}

export function readMessages(db: DatabaseSync, options: ReadMessagesOptions): ReadMessagesResult {
  const unreadOnly = options.unreadOnly ?? true
  const advanceWatermark = options.advanceWatermark ?? unreadOnly

  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit <= 0)) {
    throw new StoreValidationError(
      `limit must be a positive integer, received: ${String(options.limit)}`,
    )
  }

  const execute = (): ReadMessagesResult => {
    const channels = resolveTargetChannels(db, options.agentId, options.channelId)
    if (channels.length === 0) {
      return { messages: [], watermarks: {} }
    }

    const channelIds = channels.map((channel) => channel.id)
    const placeholders = channelIds.map(() => '?').join(', ')

    let sql: string
    const params: SQLInputValue[] = []

    if (unreadOnly) {
      sql = `
        SELECT m.*
        FROM messages m
        LEFT JOIN message_reads mr
          ON mr.channel_id = m.channel_id AND mr.agent_id = ?
        WHERE m.channel_id IN (${placeholders})
          AND m.id > COALESCE(mr.last_read_message_id, 0)
          AND (m.sender_agent_id IS NULL OR m.sender_agent_id != ?)
        ORDER BY m.id ASC
      `
      params.push(options.agentId, ...channelIds, options.agentId)
    } else {
      sql = `
        SELECT m.*
        FROM messages m
        WHERE m.channel_id IN (${placeholders})
        ORDER BY m.id ASC
      `
      params.push(...channelIds)
    }

    if (options.limit !== undefined) {
      sql += ' LIMIT ?'
      params.push(options.limit)
    }

    const messages = db
      .prepare(sql)
      .all(...params)
      .map((row) => mapMessageRow(row))

    if (advanceWatermark) {
      const maxReturnedByChannel = new Map<string, number>()
      for (const message of messages) {
        const prev = maxReturnedByChannel.get(message.channelId) ?? 0
        if (message.id > prev) {
          maxReturnedByChannel.set(message.channelId, message.id)
        }
      }

      for (const [channelId, maxId] of maxReturnedByChannel) {
        advanceMessageReadWatermark(db, options.agentId, channelId, maxId)
      }

      const wasTruncated = options.limit !== undefined && messages.length >= options.limit
      if (unreadOnly && !wasTruncated) {
        const maxPerChannelRows = db
          .prepare(
            `SELECT channel_id, MAX(id) AS max_id
             FROM messages
             WHERE channel_id IN (${placeholders})
             GROUP BY channel_id`,
          )
          .all(...channelIds)

        for (const row of maxPerChannelRows) {
          const chId = row['channel_id']
          const maxId = row['max_id']
          if (typeof chId === 'string' && typeof maxId === 'number' && maxId > 0) {
            advanceMessageReadWatermark(db, options.agentId, chId, maxId)
          }
        }
      }
    }

    const watermarks: Record<string, number> = {}
    for (const channelId of channelIds) {
      watermarks[channelId] = getMessageReadWatermark(db, options.agentId, channelId)
    }

    return { messages, watermarks }
  }

  return advanceWatermark ? withTransaction(db, execute, 'IMMEDIATE') : execute()
}

export function listChannelMessages(
  db: DatabaseSync,
  runId: string,
  channelId: string,
): MessageRecord[] {
  return db
    .prepare('SELECT * FROM messages WHERE run_id = ? AND channel_id = ? ORDER BY id ASC')
    .all(runId, channelId)
    .map((row) => mapMessageRow(row))
}

export interface UnreadChannelMessage {
  readonly channel: ChannelRecord
  readonly message: MessageRecord
}

/**
 * Lists unread messages across `agentId`'s subscribed channels without advancing read watermarks.
 * Used by `countWakeEligibleUnreadMessages` to evaluate per-message selective wake eligibility.
 */
export function listUnreadChannelMessages(
  db: DatabaseSync,
  agentId: string,
  options: {
    readonly excludeDeadEnds?: boolean
    readonly excludeNonWake?: boolean
  } = {},
): UnreadChannelMessage[] {
  const excludeDeadEnds = options.excludeDeadEnds ?? false
  const excludeNonWake = options.excludeNonWake ?? false
  const subscribed = getSubscribedChannelsForAgent(db, agentId)
  const channels = excludeDeadEnds
    ? subscribed.filter((channel) => channel.kind !== 'dead_ends')
    : subscribed
  if (channels.length === 0) {
    return []
  }

  const channelById = new Map<string, ChannelRecord>()
  const channelIds: string[] = []
  for (const channel of channels) {
    channelById.set(channel.id, channel)
    channelIds.push(channel.id)
  }

  const placeholders = channelIds.map(() => '?').join(', ')
  const nonWakeClause = excludeNonWake
    ? "AND COALESCE(json_extract(m.metadata_json, '$.nonWake'), 0) != 1"
    : ''

  const rows = db
    .prepare(
      `SELECT m.*
       FROM messages m
       LEFT JOIN message_reads mr
         ON mr.channel_id = m.channel_id AND mr.agent_id = ?
       WHERE m.channel_id IN (${placeholders})
         AND m.id > COALESCE(mr.last_read_message_id, 0)
         AND (m.sender_agent_id IS NULL OR m.sender_agent_id != ?)
         ${nonWakeClause}
       ORDER BY m.id ASC`,
    )
    .all(agentId, ...channelIds, agentId)

  const results: UnreadChannelMessage[] = []
  for (const row of rows) {
    const message = mapMessageRow(row)
    const channel = channelById.get(message.channelId)
    if (channel !== undefined) {
      results.push({ channel, message })
    }
  }
  return results
}

function loadMessageReadWatermarks(
  db: DatabaseSync,
  agentIds: readonly string[],
): Map<string, Map<string, number>> {
  const watermarks = new Map<string, Map<string, number>>()
  if (agentIds.length === 0) {
    return watermarks
  }

  const placeholders = agentIds.map(() => '?').join(', ')
  const watermarkRows = db
    .prepare(
      `SELECT agent_id, channel_id, last_read_message_id
       FROM message_reads
       WHERE agent_id IN (${placeholders})`,
    )
    .all(...agentIds)

  for (const row of watermarkRows) {
    const aId = row['agent_id']
    const cId = row['channel_id']
    const lastRead = row['last_read_message_id']
    if (typeof aId === 'string' && typeof cId === 'string' && typeof lastRead === 'number') {
      let byChannel = watermarks.get(aId)
      if (byChannel === undefined) {
        byChannel = new Map<string, number>()
        watermarks.set(aId, byChannel)
      }
      byChannel.set(cId, lastRead)
    }
  }
  return watermarks
}

/**
 * Counts unread explicit `@mention` / `to` messages targeting each requested agent ID
 * across all non-`#dead-ends`, non-`nonWake` channels in `runId`.
 */
export function countUnreadMentionsForAgents(
  db: DatabaseSync,
  runId: string,
  agentIds: readonly string[],
): Map<string, number> {
  const counts = new Map<string, number>()
  if (agentIds.length === 0) {
    return counts
  }

  const runAgents = listAgentsByRun(db, runId)
  const agentById = new Map(runAgents.map((agent) => [agent.id, agent]))
  const knownAgentIds = new Set(agentById.keys())
  const leadAgentId = findLeadAgentId(runAgents)

  const candidateRows = db
    .prepare(
      `SELECT m.*
       FROM messages m
       INNER JOIN channels c ON c.id = m.channel_id
       WHERE m.run_id = ?
         AND c.kind != 'dead_ends'
         AND COALESCE(json_extract(m.metadata_json, '$.nonWake'), 0) != 1
         AND (m.metadata_json IS NOT NULL OR instr(m.body, '@') > 0)
       ORDER BY m.id ASC`,
    )
    .all(runId)

  if (candidateRows.length === 0) {
    return counts
  }

  const watermarks = loadMessageReadWatermarks(db, agentIds)
  const targetAgentSet = new Set(agentIds)

  for (const row of candidateRows) {
    const message = mapMessageRow(row)
    const sender =
      message.senderAgentId !== null ? (agentById.get(message.senderAgentId) ?? null) : null
    const targeting = extractMessageWakeTargeting(message, sender, knownAgentIds, leadAgentId)
    if (targeting.wakeTargets.size === 0) {
      continue
    }

    for (const targetId of targeting.wakeTargets) {
      if (!targetAgentSet.has(targetId) || message.senderAgentId === targetId) {
        continue
      }
      const lastRead = watermarks.get(targetId)?.get(message.channelId) ?? 0
      if (message.id > lastRead) {
        counts.set(targetId, (counts.get(targetId) ?? 0) + 1)
      }
    }
  }

  return counts
}

export interface UnreadCrossBranchMention {
  readonly targetAgentId: string
  readonly channel: ChannelRecord
  readonly message: MessageRecord
}

/**
 * Lists unread scoped-channel `@mention` / `to` messages targeting non-terminal workers
 * that are not subscribed to that scoped channel. Used on `sprawl resume` to re-hydrate
 * bridged cross-branch wake prompts from SQLite WAL state.
 */
export function listUnreadCrossBranchMentions(
  db: DatabaseSync,
  runId: string,
): UnreadCrossBranchMention[] {
  const runAgents = listAgentsByRun(db, runId)
  const activeWorkers = runAgents.filter(
    (agent) => agent.role === 'worker' && !TERMINAL_AGENT_STATUSES.has(agent.status),
  )
  if (activeWorkers.length === 0) {
    return []
  }

  const scopedChannels = getChannelsByRun(db, runId, 'scoped')
  if (scopedChannels.length === 0) {
    return []
  }

  const channelById = new Map(scopedChannels.map((channel) => [channel.id, channel]))
  const candidateRows = db
    .prepare(
      `SELECT m.*
       FROM messages m
       INNER JOIN channels c ON c.id = m.channel_id
       WHERE m.run_id = ?
         AND c.kind = 'scoped'
         AND COALESCE(json_extract(m.metadata_json, '$.nonWake'), 0) != 1
         AND (m.metadata_json IS NOT NULL OR instr(m.body, '@') > 0)
       ORDER BY m.id ASC`,
    )
    .all(runId)

  if (candidateRows.length === 0) {
    return []
  }

  const agentById = new Map(runAgents.map((agent) => [agent.id, agent]))
  const activeWorkerById = new Map(activeWorkers.map((agent) => [agent.id, agent]))
  const knownAgentIds = new Set(agentById.keys())
  const leadAgentId = findLeadAgentId(runAgents)
  const watermarks = loadMessageReadWatermarks(
    db,
    activeWorkers.map((agent) => agent.id),
  )

  const results: UnreadCrossBranchMention[] = []
  for (const row of candidateRows) {
    const message = mapMessageRow(row)
    const channel = channelById.get(message.channelId)
    if (channel === undefined) {
      continue
    }
    const sender =
      message.senderAgentId !== null ? (agentById.get(message.senderAgentId) ?? null) : null
    const targeting = extractMessageWakeTargeting(message, sender, knownAgentIds, leadAgentId)
    if (targeting.wakeTargets.size === 0) {
      continue
    }

    for (const targetId of targeting.wakeTargets) {
      if (message.senderAgentId === targetId) {
        continue
      }
      const target = activeWorkerById.get(targetId)
      if (target === undefined || isAgentSubscribedToChannel(target, channel)) {
        continue
      }
      const lastRead = watermarks.get(targetId)?.get(channel.id) ?? 0
      if (message.id > lastRead) {
        results.push({ targetAgentId: targetId, channel, message })
      }
    }
  }

  return results
}
