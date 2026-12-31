import { describe, expect, it } from 'vitest'
import * as orchestratorModule from '@/orchestrator/index'

describe('orchestrator/index barrel exports', () => {
  it('exports all primary orchestrator classes and helpers', () => {
    expect(typeof orchestratorModule.SwarmOrchestrator).toBe('function')
    expect(typeof orchestratorModule.createSwarmOrchestrator).toBe('function')
    expect(typeof orchestratorModule.ConcurrencySemaphore).toBe('function')
    expect(typeof orchestratorModule.MessageRouter).toBe('function')
    expect(typeof orchestratorModule.SwarmWatchdog).toBe('function')
    expect(typeof orchestratorModule.AgentRunner).toBe('function')
    expect(typeof orchestratorModule.ProposalEvaluator).toBe('function')
    expect(typeof orchestratorModule.bootstrapRootCohort).toBe('function')
    expect(typeof orchestratorModule.buildFallbackDiverseChildren).toBe('function')
    expect(typeof orchestratorModule.buildSprawlReportInput).toBe('function')
    expect(typeof orchestratorModule.flushSqliteWal).toBe('function')
  })
})
