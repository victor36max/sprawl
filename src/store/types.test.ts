import { describe, expect, it } from 'vitest'
import {
  AGENT_STATUSES,
  DEFAULT_CHANNEL_NAMES,
  ISO_UTC_MS_REGEX,
  InvalidAgentTransitionError,
  MigrationError,
  StoreError,
  StoreNotFoundError,
  StoreValidationError,
  TERMINAL_AGENT_STATUSES,
  formatIsoTimestamp,
  isValidAgentStatusTransition,
  nowIso,
  resolveProposalPromotionAgentId,
} from '@/store/types'

describe('store types and helpers', () => {
  it('formats ISO-8601 UTC millisecond timestamps and supports custom clocks', () => {
    const fixed = new Date('2026-12-30T10:15:20.123Z')
    expect(formatIsoTimestamp(fixed)).toBe('2026-12-30T10:15:20.123Z')
    expect(nowIso(() => fixed)).toBe('2026-12-30T10:15:20.123Z')
    expect(nowIso()).toMatch(ISO_UTC_MS_REGEX)
    expect(() => formatIsoTimestamp(new Date(Number.NaN))).toThrow(StoreValidationError)
  })

  it('validates agent status transitions according to the lifecycle state machine', () => {
    expect(isValidAgentStatusTransition('queued', 'running')).toBe(true)
    expect(isValidAgentStatusTransition('running', 'sleeping')).toBe(true)
    expect(isValidAgentStatusTransition('sleeping', 'queued')).toBe(true)
    expect(isValidAgentStatusTransition('running', 'completed')).toBe(true)
    expect(isValidAgentStatusTransition('running', 'queued')).toBe(true)
    expect(isValidAgentStatusTransition('queued', 'sleeping')).toBe(false)

    for (const status of AGENT_STATUSES) {
      expect(isValidAgentStatusTransition(status, status)).toBe(true)
    }

    for (const terminal of TERMINAL_AGENT_STATUSES) {
      expect(isValidAgentStatusTransition(terminal, 'running')).toBe(false)
      expect(isValidAgentStatusTransition(terminal, 'queued')).toBe(false)
    }
  })

  it('exposes structured error subclasses and default channel names', () => {
    const base = new StoreError('CUSTOM', 'boom')
    expect(base.code).toBe('CUSTOM')

    const notFound = new StoreNotFoundError('missing')
    expect(notFound).toBeInstanceOf(StoreError)
    expect(notFound.code).toBe('NOT_FOUND')

    const transition = new InvalidAgentTransitionError('a1', 'completed', 'running')
    expect(transition.agentId).toBe('a1')
    expect(transition.fromStatus).toBe('completed')
    expect(transition.toStatus).toBe('running')
    expect(transition.code).toBe('INVALID_TRANSITION')

    const migrationErr = new MigrationError('bad migration')
    expect(migrationErr.code).toBe('MIGRATION_ERROR')

    expect(DEFAULT_CHANNEL_NAMES).toEqual({
      findings: '#findings',
      deadEnds: '#dead-ends',
      global: '#global',
      rootScoped: '#root',
    })

    expect(resolveProposalPromotionAgentId({ agentId: 'a0', sourceAgentId: null })).toBe('a0')
    expect(resolveProposalPromotionAgentId({ agentId: 'a0', sourceAgentId: 'a2' })).toBe('a2')
  })
})
