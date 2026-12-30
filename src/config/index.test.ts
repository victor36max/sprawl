import { describe, expect, it } from 'vitest'
import * as config from '@/config'

describe('config barrel exports', () => {
  it('re-exports duration, schema, loader, and pool utilities', () => {
    expect(config.parseDurationMs('90s')).toBe(90_000)
    expect(config.DEFAULT_RUN_CONFIG.branchFactor).toBe(3)
    expect(typeof config.loadRunConfig).toBe('function')
    expect(typeof config.saveSprawlConfig).toBe('function')
    expect(typeof config.loadLauncherConfigDraft).toBe('function')
    expect(typeof config.resolveHarnessPool).toBe('function')
    expect(typeof config.allocateCohortProfiles).toBe('function')
    expect(typeof config.createPoolDistributor).toBe('function')
  })
})
