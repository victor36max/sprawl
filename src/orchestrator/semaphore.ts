import { OrchestratorError } from '@/orchestrator/types'

export class SemaphoreCancelledError extends Error {
  readonly key: string

  constructor(key: string, reason: string) {
    super(`Semaphore acquisition cancelled for "${key}": ${reason}`)
    this.name = 'SemaphoreCancelledError'
    this.key = key
  }
}

interface WaiterEntry {
  readonly key: string
  readonly priority: number
  readonly sequence: number
  readonly resolve: () => void
  readonly reject: (error: Error) => void
  readonly cleanup: () => void
}

export interface AcquireSlotOptions {
  /** Higher priority acquires earlier when multiple waiters are queued. Default 0. */
  readonly priority?: number
  /** Optional abort signal to cancel waiting before a slot is granted. */
  readonly signal?: AbortSignal
}

/**
 * Bounded concurrency semaphore enforcing `--max-concurrent` active agent slots.
 *
 * - Supports FIFO ordering within the same priority level (higher priority first).
 * - Supports pausing admissions (used during `paused_human` Human Gate).
 * - Supports cancelling individual queued keys (used when pruning queued agents)
 *   and bulk cancellation (used on instant winner cancellation or shutdown).
 * - `release(key)` is idempotent so sleep/prune/exit paths never double-free slots.
 */
export class ConcurrencySemaphore {
  private currentMaxConcurrent: number

  private readonly active = new Set<string>()
  private readonly waiters: WaiterEntry[] = []
  private paused = false
  private sequenceCounter = 0

  constructor(maxConcurrent: number) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new OrchestratorError(
        'INVALID_CONFIG',
        `maxConcurrent must be an integer >= 1, received: ${String(maxConcurrent)}`,
      )
    }
    this.currentMaxConcurrent = maxConcurrent
  }

  get maxConcurrent(): number {
    return this.currentMaxConcurrent
  }

  setMaxConcurrent(nextMaxConcurrent: number): void {
    if (!Number.isInteger(nextMaxConcurrent) || nextMaxConcurrent < 1) {
      throw new OrchestratorError(
        'INVALID_CONFIG',
        `maxConcurrent must be an integer >= 1, received: ${String(nextMaxConcurrent)}`,
      )
    }
    this.currentMaxConcurrent = nextMaxConcurrent
    this.drain()
  }

  get activeCount(): number {
    return this.active.size
  }

  get queuedCount(): number {
    return this.waiters.length
  }

  get availableSlots(): number {
    return Math.max(0, this.maxConcurrent - this.active.size)
  }

  get isPaused(): boolean {
    return this.paused
  }

  hasActive(key: string): boolean {
    return this.active.has(key)
  }

  hasQueued(key: string): boolean {
    return this.waiters.some((entry) => entry.key === key)
  }

  activeKeys(): readonly string[] {
    return [...this.active]
  }

  queuedKeys(): readonly string[] {
    return this.waiters.map((entry) => entry.key)
  }

  /**
   * Attempts immediate non-blocking slot acquisition. Returns `true` if the key
   * now holds a slot (including if it already held one), or `false` if saturated/paused.
   */
  tryAcquire(key: string): boolean {
    if (this.active.has(key)) {
      return true
    }
    if (this.paused || this.active.size >= this.maxConcurrent) {
      return false
    }
    this.active.add(key)
    return true
  }

  /**
   * Acquires a concurrency slot for `key`, queueing if slots are full or admissions are paused.
   * Rejects with `SemaphoreCancelledError` if cancelled via `cancelQueued`, `cancelAllQueued`, or `signal`.
   */
  acquire(key: string, options: AcquireSlotOptions = {}): Promise<void> {
    if (this.active.has(key)) {
      return Promise.resolve()
    }
    if (options.signal?.aborted) {
      return Promise.reject(new SemaphoreCancelledError(key, 'aborted before acquire'))
    }
    if (!this.paused && this.active.size < this.maxConcurrent && this.waiters.length === 0) {
      this.active.add(key)
      return Promise.resolve()
    }

    // Deduplicate: if this key is already queued, cancel the stale entry or reject?
    // Replace existing waiter cleanly only if caller explicitly cancelled; otherwise reject duplicate.
    if (this.hasQueued(key)) {
      return Promise.reject(
        new OrchestratorError('INVALID_STATE', `Key "${key}" is already queued for a slot`),
      )
    }

    const priority = options.priority ?? 0
    const sequence = (this.sequenceCounter += 1)

    return new Promise<void>((resolve, reject) => {
      let settled = false

      const onAbort = (): void => {
        if (settled) {
          return
        }
        settled = true
        this.removeWaiter(entry)
        reject(new SemaphoreCancelledError(key, 'abort signal triggered'))
      }

      const cleanup = (): void => {
        options.signal?.removeEventListener('abort', onAbort)
      }

      const entry: WaiterEntry = {
        key,
        priority,
        sequence,
        resolve: () => {
          if (settled) {
            return
          }
          settled = true
          cleanup()
          resolve()
        },
        reject: (error: Error) => {
          if (settled) {
            return
          }
          settled = true
          cleanup()
          reject(error)
        },
        cleanup,
      }

      if (options.signal !== undefined) {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }

      this.insertWaiter(entry)
      this.drain()
    })
  }

  /**
   * Releases a held slot for `key` (idempotent) and immediately admits the next queued waiter if unpaused.
   */
  release(key: string): boolean {
    const removed = this.active.delete(key)
    if (removed) {
      this.drain()
    }
    return removed
  }

  /**
   * Cancels a specific queued waiter (e.g. when a queued branch is pruned before starting).
   */
  cancelQueued(key: string, reason = 'cancelled'): boolean {
    const index = this.waiters.findIndex((entry) => entry.key === key)
    if (index === -1) {
      return false
    }
    const [removed] = this.waiters.splice(index, 1)
    if (removed !== undefined) {
      removed.reject(new SemaphoreCancelledError(key, reason))
      return true
    }
    return false
  }

  /**
   * Cancels all currently queued waiters (e.g. on instant winner cancellation or shutdown).
   */
  cancelAllQueued(reason = 'cancelled'): number {
    const pending = this.waiters.splice(0, this.waiters.length)
    for (const entry of pending) {
      entry.reject(new SemaphoreCancelledError(entry.key, reason))
    }
    return pending.length
  }

  /**
   * Pauses granting new slots to queued waiters (in-flight active slots continue unaffected).
   */
  pauseAdmissions(): void {
    this.paused = true
  }

  /**
   * Resumes granting slots and immediately drains queued waiters up to `maxConcurrent`.
   */
  resumeAdmissions(): void {
    if (!this.paused) {
      return
    }
    this.paused = false
    this.drain()
  }

  private insertWaiter(entry: WaiterEntry): void {
    let insertAt = this.waiters.length
    for (let i = 0; i < this.waiters.length; i += 1) {
      const existing = this.waiters[i]
      if (
        existing !== undefined &&
        (entry.priority > existing.priority ||
          (entry.priority === existing.priority && entry.sequence < existing.sequence))
      ) {
        insertAt = i
        break
      }
    }
    this.waiters.splice(insertAt, 0, entry)
  }

  private removeWaiter(target: WaiterEntry): void {
    const index = this.waiters.indexOf(target)
    if (index !== -1) {
      this.waiters.splice(index, 1)
    }
    target.cleanup()
  }

  private drain(): void {
    while (!this.paused && this.active.size < this.maxConcurrent && this.waiters.length > 0) {
      const next = this.waiters.shift()
      if (next === undefined) {
        break
      }
      if (this.active.has(next.key)) {
        next.resolve()
        continue
      }
      this.active.add(next.key)
      next.resolve()
    }
  }
}
