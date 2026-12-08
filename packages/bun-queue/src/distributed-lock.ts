import type { RedisClient } from 'bun'
import process from 'node:process'
import { scriptLoader } from './commands'
import { createLogger } from './logger'
import { generateId } from './utils'

export interface LockOptions {
  /**
   * Lock duration in milliseconds (defaults to 30000 ms / 30 seconds)
   */
  duration?: number

  /**
   * Whether to automatically extend the lock as it approaches expiration (defaults to true)
   */
  autoExtend?: boolean

  /**
   * How often to extend the lock (defaults to 2/3 of the duration)
   */
  extendInterval?: number

  /**
   * Number of retries to acquire the lock if it's already locked (defaults to 0)
   */
  retries?: number

  /**
   * Delay between retries in milliseconds (defaults to 100ms)
   */
  retryDelay?: number

  /**
   * Optional callback invoked if automatic lock extension detects that the lock was lost.
   */
  onLockLost?: (resource: string, token: string) => void
}

export interface FencedLockResult {
  token: string
  fencingToken: number
}

/**
 * Distributed lock implementation using Redis with atomic Lua compare-and-delete
 * and compare-and-extend scripts.
 */
export class DistributedLock {
  private redisClient: RedisClient
  private prefix: string
  private readonly logger = createLogger('lock')

  private static autoExtendTimers = new Map<string, { timer: ReturnType<typeof setInterval>, released: boolean }>()
  private static exitHookRegistered = false

  constructor(redisClient: RedisClient, prefix = 'lock') {
    this.redisClient = redisClient
    this.prefix = prefix
  }

  /**
   * Acquire a lock.
   * @returns Lock token if successfully acquired, null otherwise
   */
  async acquire(resource: string, options: LockOptions = {}): Promise<string | null> {
    const lockKey = this.getLockKey(resource)
    const token = generateId()
    const duration = options.duration ?? 30000
    const retries = options.retries ?? 0
    const retryDelay = options.retryDelay ?? 100

    if (!Number.isFinite(duration) || duration < 1) {
      throw new Error('Lock duration must be at least 1ms')
    }
    if (!Number.isFinite(retries) || retries < 0) {
      throw new Error('Lock retries must be a non-negative number')
    }

    for (let attempt = 0; attempt <= retries; attempt++) {
      const result = await this.redisClient.send('SET', [
        lockKey,
        token,
        'NX',
        'PX',
        Math.floor(duration).toString(),
      ])

      if (result === 'OK') {
        this.logger.debug(`Acquired lock ${resource} with token ${token}`)

        if (options.autoExtend !== false) {
          const requested = Math.floor(options.extendInterval ?? (duration * 2 / 3))
          const maxSafe = Math.max(10, Math.floor(duration * 0.8))
          const extendInterval = Math.max(10, Math.min(maxSafe, requested))
          this.setupAutoExtend(resource, token, duration, extendInterval, options.onLockLost)
        }

        return token
      }

      if (attempt < retries) {
        // Add jitter to avoid thundering herds across competing workers
        const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(retryDelay * 0.5)))
        await new Promise(resolve => setTimeout(resolve, Math.max(1, retryDelay + jitter)))
      }
    }

    this.logger.debug(`Failed to acquire lock ${resource} after ${retries + 1} attempts`)
    return null
  }

  /**
   * Atomically acquire a lock and obtain a monotonic fencing token in a single Lua script
   * with bounded fence-key TTL (prevents expired workers from receiving higher fence tokens).
   */
  async acquireWithFence(resource: string, options: LockOptions = {}): Promise<FencedLockResult | null> {
    const lockKey = this.getLockKey(resource)
    const fenceKey = `${lockKey}:fence`
    const token = generateId()
    const duration = options.duration ?? 30000
    const retries = options.retries ?? 0
    const retryDelay = options.retryDelay ?? 100

    if (!Number.isFinite(duration) || duration < 1) {
      throw new Error('Lock duration must be at least 1ms')
    }
    if (!Number.isFinite(retries) || retries < 0) {
      throw new Error('Lock retries must be a non-negative number')
    }

    // Keep fence key alive well past lock duration so monotonicity holds across handoffs, without leaking forever
    const fenceTtlMs = Math.max(Math.floor(duration) * 10, 86_400_000)

    for (let attempt = 0; attempt <= retries; attempt++) {
      const fencingToken = Number(await scriptLoader.execCommand(
        this.redisClient,
        'lockAcquireWithFence',
        [lockKey, fenceKey],
        [token, Math.floor(duration).toString(), fenceTtlMs.toString()],
      ))

      if (fencingToken > 0) {
        this.logger.debug(`Acquired fenced lock ${resource} with token ${token} (fence=${fencingToken})`)
        if (options.autoExtend !== false) {
          const requested = Math.floor(options.extendInterval ?? (duration * 2 / 3))
          const maxSafe = Math.max(10, Math.floor(duration * 0.8))
          const extendInterval = Math.max(10, Math.min(maxSafe, requested))
          this.setupAutoExtend(resource, token, duration, extendInterval, options.onLockLost)
        }
        return { token, fencingToken }
      }

      if (attempt < retries) {
        const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(retryDelay * 0.5)))
        await new Promise(resolve => setTimeout(resolve, Math.max(1, retryDelay + jitter)))
      }
    }

    return null
  }

  /**
   * Atomically release a lock only if we still own it, and stop its auto-extend timer.
   */
  async release(resource: string, token: string): Promise<boolean> {
    this.clearAutoExtend(resource, token)

    const lockKey = this.getLockKey(resource)
    const result = await scriptLoader.execCommand(
      this.redisClient,
      'lockRelease',
      [lockKey],
      [token],
    )

    const released = Number(result) === 1
    if (released) {
      this.logger.debug(`Released lock ${resource} with token ${token}`)
    }
    else {
      this.logger.debug(`Failed to release lock ${resource} with token ${token}`)
    }
    return released
  }

  /**
   * Check if a lock exists without acquiring it.
   */
  async isLocked(resource: string): Promise<boolean> {
    const lockKey = this.getLockKey(resource)
    const result = await this.redisClient.exists(lockKey)
    return Boolean(result)
  }

  /**
   * Atomically extend a lock's duration only if we still own it.
   */
  async extend(resource: string, token: string, duration: number): Promise<boolean> {
    if (!Number.isFinite(duration) || duration < 1) {
      throw new Error('Lock duration must be at least 1ms')
    }

    const lockKey = this.getLockKey(resource)
    const result = await scriptLoader.execCommand(
      this.redisClient,
      'lockExtend',
      [lockKey],
      [token, Math.floor(duration).toString()],
    )

    const extended = Number(result) === 1 || result === true
    if (extended) {
      this.logger.debug(`Extended lock ${resource} with token ${token} for ${duration}ms`)
    }
    else {
      this.logger.debug(`Failed to extend lock ${resource} with token ${token}`)
    }
    return extended
  }

  /**
   * Number of active auto-extend timers (useful for leak diagnostics & testing).
   */
  static activeTimerCount(): number {
    return DistributedLock.autoExtendTimers.size
  }

  private getTimerKey(resource: string, token: string): string {
    return `${this.prefix}:${resource}:${token}`
  }

  private clearAutoExtend(resource: string, token: string): void {
    const timerKey = this.getTimerKey(resource, token)
    const entry = DistributedLock.autoExtendTimers.get(timerKey)
    if (entry) {
      entry.released = true
      clearInterval(entry.timer)
      DistributedLock.autoExtendTimers.delete(timerKey)
    }
  }

  private setupAutoExtend(
    resource: string,
    token: string,
    duration: number,
    interval: number,
    onLockLost?: (resource: string, token: string) => void,
  ): void {
    const timerKey = this.getTimerKey(resource, token)
    let consecutiveErrors = 0
    let inFlight = false
    const entry = { timer: null as unknown as ReturnType<typeof setInterval>, released: false }

    const autoExtendId = setInterval(async () => {
      if (entry.released || inFlight) return
      inFlight = true
      try {
        const extended = await this.extend(resource, token, duration)
        consecutiveErrors = 0

        if (!extended && !entry.released) {
          this.clearAutoExtend(resource, token)
          this.logger.debug(`Stopped auto-extension for lock ${resource}`)
          onLockLost?.(resource, token)
        }
      }
      catch (error) {
        if (entry.released) return
        consecutiveErrors += 1
        this.logger.error(`Error extending lock ${resource}: ${(error as Error).message}`)
        // Tolerate 1 transient network blip; stop after 2 consecutive failures
        if (consecutiveErrors >= 2) {
          this.clearAutoExtend(resource, token)
          onLockLost?.(resource, token)
        }
      }
      finally {
        inFlight = false
      }
    }, interval)

    if (typeof autoExtendId.unref === 'function') {
      autoExtendId.unref()
    }

    entry.timer = autoExtendId
    DistributedLock.autoExtendTimers.set(timerKey, entry)

    if (typeof process !== 'undefined' && !DistributedLock.exitHookRegistered) {
      DistributedLock.exitHookRegistered = true
      process.once('exit', () => {
        for (const item of DistributedLock.autoExtendTimers.values()) {
          item.released = true
          clearInterval(item.timer)
        }
        DistributedLock.autoExtendTimers.clear()
      })
    }
  }

  private getLockKey(resource: string): string {
    return `${this.prefix}:${resource}`
  }

  /**
   * Execute a function while holding a distributed lock.
   * Preserves any error thrown by `fn` even if `release()` also fails.
   */
  async withLock<T>(resource: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
    const token = await this.acquire(resource, options)

    if (!token) {
      throw new Error(`Failed to acquire lock for resource ${resource}`)
    }

    try {
      return await fn()
    }
    finally {
      try {
        await this.release(resource, token)
      }
      catch (releaseErr) {
        this.logger.warn(`Error releasing lock ${resource}: ${(releaseErr as Error).message}`)
      }
    }
  }
}
