import { describe, expect, it } from 'vitest'
import { DEFAULT_RUN_CONFIG, type LauncherConfigDraft } from '@/config/index'
import {
  buildConfigFileFromDraft,
  createLauncherDraft,
  isResumableRunStatus,
  parseNonNegativeIntInput,
  parseOptionalCostInput,
  parseOptionalDurationInput,
  parsePositiveIntInput,
  resolveRunStatusHatch,
  validateLauncherDraft,
} from './launcher-types'

function makeConfigDraft(): LauncherConfigDraft {
  return {
    merged: {
      branchFactor: DEFAULT_RUN_CONFIG.branchFactor,
      leadFraming: DEFAULT_RUN_CONFIG.leadFraming,
      maxDepth: DEFAULT_RUN_CONFIG.maxDepth,
      maxAgents: DEFAULT_RUN_CONFIG.maxAgents,
      maxConcurrent: DEFAULT_RUN_CONFIG.maxConcurrent,
      verifyMode: 'pass-fail',
      direction: 'max',
      workspaceMode: 'auto',
      theme: 'auto',
      sandbox: false,
      headless: false,
      profiles: {
        'agy-high': { name: 'agy-high', harness: 'agy', effort: 'high' },
      },
      configDefaultPool: ['agy-high', 'pi'],
      criticProfile: 'pi',
    },
    detectedHarnesses: ['agy', 'pi'],
    availableProfiles: {
      agy: { name: 'agy', harness: 'agy' },
      pi: { name: 'pi', harness: 'pi' },
      'agy-high': { name: 'agy-high', harness: 'agy', effort: 'high' },
    },
    activePoolNames: ['agy-high', 'pi'],
    criticProfileName: 'pi',
    sources: {},
    defaultScope: 'project',
  }
}

describe('launcher-types', () => {
  it('maps run statuses to non-color hatch states and resumability accurately', () => {
    expect(resolveRunStatusHatch('paused_human')).toBe('sleeping')
    expect(resolveRunStatusHatch('running')).toBe('running')
    expect(resolveRunStatusHatch('booting')).toBe('queued')
    expect(resolveRunStatusHatch('completed')).toBe('leading')
    expect(resolveRunStatusHatch('failed')).toBe('conflict')
    expect(resolveRunStatusHatch('cancelled')).toBe('conflict')

    expect(isResumableRunStatus('running')).toBe(true)
    expect(isResumableRunStatus('paused_human')).toBe(true)
    expect(isResumableRunStatus('booting')).toBe(true)
    expect(isResumableRunStatus('failed')).toBe(false)
    expect(isResumableRunStatus('completed')).toBe(false)
    expect(isResumableRunStatus('cancelled')).toBe(false)
  })

  it('builds draft from merged config and validates valid & invalid drafts cleanly', () => {
    const draft = createLauncherDraft(makeConfigDraft())
    expect(draft.verifyMode).toBe('none')
    expect(draft.activePool).toEqual(['agy-high', 'pi'])
    expect(draft.criticProfile).toBe('pi')

    // Missing prompt fails launch validation, succeeds save-defaults validation
    const missingPrompt = validateLauncherDraft(draft, { requirePrompt: true })
    expect(missingPrompt.ok).toBe(false)
    if (!missingPrompt.ok) {
      expect(missingPrompt.errors[0]).toContain('Problem prompt is required')
    }

    const saveOk = validateLauncherDraft(draft, { requirePrompt: false })
    expect(saveOk.ok).toBe(true)

    // Invalid verifier, targetScore, maxTime, maxCost, empty pool all report clear errors
    const invalid = validateLauncherDraft(
      {
        ...draft,
        prompt: 'Test problem',
        activePool: [],
        verifyMode: 'numeric',
        verifyCmd: '',
        targetScoreRaw: 'not-a-number',
        maxTimeRaw: 'forever',
        maxCostRaw: '-5',
      },
      { requirePrompt: true },
    )
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(invalid.errors.join('\n')).toContain('at least one harness profile')
      expect(invalid.errors.join('\n')).toContain('requires a non-empty verifier command')
      expect(invalid.errors.join('\n')).toContain('Invalid target score')
      expect(invalid.errors.join('\n')).toContain('Invalid max time')
      expect(invalid.errors.join('\n')).toContain('Invalid max cost')
    }

    // Valid numeric optimization draft produces clean overrides and ConfigFile
    const validNumeric = validateLauncherDraft(
      {
        ...draft,
        prompt: 'Optimize kernel throughput',
        branchFactor: 4,
        verifyMode: 'numeric',
        verifyCmd: 'bun run bench',
        direction: 'min',
        targetScoreRaw: '12.5',
        maxTimeRaw: '45m',
        maxCostRaw: '$20',
        workspaceMode: 'shared',
        sandbox: true,
      },
      { requirePrompt: true },
    )
    expect(validNumeric.ok).toBe(true)
    if (validNumeric.ok) {
      expect(validNumeric.overrides.branchFactor).toBe(4)
      expect(validNumeric.overrides.verify).toBe('bun run bench')
      expect(validNumeric.overrides.verifyMode).toBe('numeric')
      expect(validNumeric.overrides.direction).toBe('min')
      expect(validNumeric.overrides.targetScore).toBe(12.5)
      expect(validNumeric.overrides.maxTimeMs).toBe(45 * 60_000)
      expect(validNumeric.overrides.maxCost).toBe(20)
      expect(validNumeric.overrides.workspaceMode).toBe('shared')
      expect(validNumeric.overrides.sandbox).toBe(true)
      expect(validNumeric.configFile.profiles).toEqual({
        'agy-high': { harness: 'agy', effort: 'high' },
      })
    }

    // Plain builtin profiles are omitted from configFile.profiles
    const cfg = buildConfigFileFromDraft({
      ...draft,
      profiles: { agy: { name: 'agy', harness: 'agy' } },
      activePool: ['agy'],
    })
    expect(cfg.profiles).toBeUndefined()
    expect(cfg.defaultPool).toEqual(['agy'])

    // Switching verifyMode to 'none' ignores leftover targetScoreRaw and omits verify/targetScore
    const noneMode = validateLauncherDraft(
      {
        ...draft,
        prompt: 'Open-ended architecture review',
        verifyMode: 'none',
        verifyCmd: 'bun run bench',
        targetScoreRaw: '95',
      },
      { requirePrompt: true },
    )
    expect(noneMode.ok).toBe(true)
    if (noneMode.ok) {
      expect(noneMode.overrides.verify).toBeUndefined()
      expect(noneMode.overrides.targetScore).toBeUndefined()
      expect(noneMode.configFile.verify).toBeUndefined()
      expect(noneMode.configFile.targetScore).toBeUndefined()
    }

    // Shared input parsers validate ints, durations, and USD costs
    expect(parsePositiveIntInput('4')).toBe(4)
    expect(parsePositiveIntInput('0')).toBeUndefined()
    expect(parseNonNegativeIntInput('0')).toBe(0)
    expect(parseNonNegativeIntInput('-1')).toBeUndefined()
    expect(parseOptionalDurationInput('none', { allowNoneKeyword: true })).toEqual({
      ok: true,
      ms: null,
    })
    expect(parseOptionalDurationInput('15m')).toEqual({ ok: true, ms: 900_000 })
    expect(parseOptionalDurationInput('bad').ok).toBe(false)
    expect(parseOptionalCostInput('none', { allowNoneKeyword: true })).toEqual({
      ok: true,
      cost: null,
    })
    expect(parseOptionalCostInput('$12.5')).toEqual({ ok: true, cost: 12.5 })
    expect(parseOptionalCostInput('-2').ok).toBe(false)
  })
})
