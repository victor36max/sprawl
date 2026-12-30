import { describe, expect, it } from 'vitest'
import { ConcurrencySemaphore, SemaphoreCancelledError } from '@/orchestrator/semaphore'
import { OrchestratorError } from '@/orchestrator/types'

describe('ConcurrencySemaphore', () => {
  it('validates maxConcurrent >= 1', () => {
    expect(() => new ConcurrencySemaphore(0)).toThrow(OrchestratorError)
    expect(() => new ConcurrencySemaphore(-2)).toThrow(OrchestratorError)
    expect(() => new ConcurrencySemaphore(1.5)).toThrow(OrchestratorError)
  })

  it('enforces maxConcurrent, queues overflow in priority/FIFO order, and releases idempotently', async () => {
    const sem = new ConcurrencySemaphore(2)
    await sem.acquire('a1')
    await sem.acquire('a2')
    expect(sem.activeCount).toBe(2)
    expect(sem.availableSlots).toBe(0)
    expect(sem.tryAcquire('a3')).toBe(false)
    expect(sem.tryAcquire('a1')).toBe(true)

    const grantedOrder: string[] = []
    const p3 = sem.acquire('a3', { priority: 1 }).then(() => {
      grantedOrder.push('a3')
    })
    const p4 = sem.acquire('a4', { priority: 10 }).then(() => {
      grantedOrder.push('a4')
    })
    const p5 = sem.acquire('a5', { priority: 1 }).then(() => {
      grantedOrder.push('a5')
    })

    expect(sem.queuedCount).toBe(3)
    expect(sem.queuedKeys()).toEqual(['a4', 'a3', 'a5'])

    // Duplicate queued key rejects cleanly
    await expect(sem.acquire('a3')).rejects.toThrow(OrchestratorError)

    // Release a1 -> high-priority a4 acquires first
    expect(sem.release('a1')).toBe(true)
    expect(sem.release('a1')).toBe(false) // idempotent
    await p4
    expect(sem.hasActive('a4')).toBe(true)

    // Release a2 -> FIFO among equal-priority a3, a5
    sem.release('a2')
    await p3
    expect(sem.hasActive('a3')).toBe(true)

    sem.release('a4')
    await p5
    expect(grantedOrder).toEqual(['a4', 'a3', 'a5'])
    expect(sem.activeKeys().toSorted()).toEqual(['a3', 'a5'])
  })

  it('supports pauseAdmissions / resumeAdmissions and selective/bulk cancellation', async () => {
    const sem = new ConcurrencySemaphore(2)
    sem.pauseAdmissions()
    expect(sem.isPaused).toBe(true)
    expect(sem.tryAcquire('a1')).toBe(false)

    const acquired: string[] = []
    const p1 = sem.acquire('a1').then(() => {
      acquired.push('a1')
    })
    const p2 = sem.acquire('a2').then(() => {
      acquired.push('a2')
    })
    const p3 = sem.acquire('a3')

    // Cancel queued a2 before resuming
    expect(sem.cancelQueued('a2', 'pruned')).toBe(true)
    expect(sem.cancelQueued('missing')).toBe(false)
    await expect(p2).rejects.toThrow(SemaphoreCancelledError)

    // Abort signal cancels queued waiter
    const ac = new AbortController()
    const p4 = sem.acquire('a4', { signal: ac.signal })
    ac.abort()
    await expect(p4).rejects.toThrow(SemaphoreCancelledError)

    // Resume admissions -> a1 and a3 acquire immediately
    sem.resumeAdmissions()
    await Promise.all([p1, p3])
    expect(acquired).toEqual(['a1'])
    expect(sem.activeCount).toBe(2)

    // Queue a5 and cancel all
    const p5 = sem.acquire('a5')
    expect(sem.cancelAllQueued('winner_found')).toBe(1)
    await expect(p5).rejects.toThrow(SemaphoreCancelledError)
  })

  it('dynamically adjusts maxConcurrent via setMaxConcurrent and drains queued waiters immediately', async () => {
    const sem = new ConcurrencySemaphore(1)
    await sem.acquire('a1')

    const granted: string[] = []
    const p2 = sem.acquire('a2').then(() => {
      granted.push('a2')
    })
    const p3 = sem.acquire('a3').then(() => {
      granted.push('a3')
    })
    expect(sem.queuedCount).toBe(2)

    expect(() => sem.setMaxConcurrent(0)).toThrow(OrchestratorError)

    // Raising maxConcurrent to 2 immediately grants a2 while a3 stays queued
    sem.setMaxConcurrent(2)
    await p2
    expect(sem.maxConcurrent).toBe(2)
    expect(granted).toEqual(['a2'])
    expect(sem.activeCount).toBe(2)
    expect(sem.queuedCount).toBe(1)

    // Lowering maxConcurrent to 1 allows active slots to finish without admitting a3 yet
    sem.setMaxConcurrent(1)
    sem.release('a1')
    expect(sem.activeCount).toBe(1)
    expect(sem.queuedCount).toBe(1)

    // Once active drops below 1, a3 acquires
    sem.release('a2')
    await p3
    expect(granted).toEqual(['a2', 'a3'])
  })
})
