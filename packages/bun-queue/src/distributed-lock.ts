import type { RedisClient } from 'bun'
import process from 'node:process'
import { scriptLoader } from './commands'
import { LockLostError } from './errors'
import { createLogger } from './logger'
import { generateId, toError } from './utils'

/** How long the last fencing token is kept at least. */
const FENCE_TTL_MS = 86_400_000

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
   * How often to extend the lock (defaults to a third of the duration, so that one failed
   * attempt does not lose it)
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
   * Called when the lock turns out to be lost: someone else holds it, or it could not be
   * extended before it ran out.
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
    const acquired = await this.tryAcquire(resource, token, options, async duration =>
      await this.redisClient.send('SET', [lockKey, token, 'NX', 'PX', String(duration)]) === 'OK')
    return acquired ? token : null
  }

  /**
   * Acquire a lock along with a number that is higher than that of every earlier holder. Pass it
   * to the storage you write to, which can then refuse a holder that lost the lock.
   */
  async acquireWithFence(resource: string, options: LockOptions = {}): Promise<FencedLockResult | null> {
    const lockKey = this.getLockKey(resource)
    const token = generateId()
    const fencingToken = await this.tryAcquire(resource, token, options, async (duration) => {
      // Tokens are never below the current time, so they keep rising even after the last one expired
      const fenceTtl = Math.max(duration * 10, FENCE_TTL_MS)
      return Number(await scriptLoader.execCommand(
        this.redisClient,
        'lockAcquireWithFence',
        [lockKey, `${lockKey}:fence`],
        [token, String(duration), String(fenceTtl), String(Date.now())],
      ))
    })
    return fencingToken ? { token, fencingToken } : null
  }

  /** Call `attempt` until it returns something, as often as `retries` allows, and keep the lock alive. */
  private async tryAcquire<R>(
    resource: string,
    token: string,
    options: LockOptions,
    attempt: (duration: number) => Promise<R>,
  ): Promise<R | null> {
    const duration = Math.floor(options.duration ?? 30000)
    const retries = options.retries ?? 0
    const retryDelay = options.retryDelay ?? 100

    if (!Number.isFinite(duration) || duration < 1) {
      throw new Error('Lock duration must be at least 1ms')
    }
    if (!Number.isFinite(retries) || retries < 0) {
      throw new Error('Lock retries must be a non-negative number')
    }

    for (let tries = 0; ; tries++) {
      const startedAt = Date.now()
      const result = await attempt(duration)
      if (result) {
        this.logger.debug(`Acquired lock ${resource} with token ${token}`)
        if (options.autoExtend !== false) this.setupAutoExtend(resource, token, duration, startedAt, options)
        return result
      }
      if (tries >= retries) break
      // Add jitter to avoid thundering herds across competing workers
      const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(retryDelay * 0.5)))
      await new Promise(resolve => setTimeout(resolve, Math.max(1, retryDelay + jitter)))
    }

    this.logger.debug(`Failed to acquire lock ${resource} after ${retries + 1} attempts`)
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
    acquiredAt: number,
    { extendInterval, onLockLost }: LockOptions,
  ): void {
    const timerKey = this.getTimerKey(resource, token)
    const interval = Math.max(10, Math.min(duration * 0.8, Math.floor(extendInterval ?? duration / 3)))
    let expiresAt = acquiredAt + duration
    let inFlight = false
    const entry = { timer: null as unknown as ReturnType<typeof setInterval>, released: false }

    const lose = (): void => {
      if (entry.released) return
      this.clearAutoExtend(resource, token)
      this.logger.warn(`Lost lock ${resource}`)
      onLockLost?.(resource, token)
    }

    const autoExtendId = setInterval(async () => {
      if (entry.released) return
      if (Date.now() >= expiresAt) {
        lose()
        return
      }
      if (inFlight) return
      inFlight = true
      try {
        const startedAt = Date.now()
        if (await this.extend(resource, token, duration)) expiresAt = startedAt + duration
        else lose()
      }
      catch (error) {
        if (!entry.released) this.logger.error(`Error extending lock ${resource}: ${toError(error).message}`)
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
   * Execute a function while holding a distributed lock. The signal is aborted if the lock is
   * lost, at which point someone else may hold it: stop the work then.
   */
  async withLock<T>(resource: string, fn: (signal: AbortSignal) => Promise<T>, options: LockOptions = {}): Promise<T> {
    const lost = new AbortController()
    const token = await this.acquire(resource, {
      ...options,
      onLockLost: (...args) => {
        lost.abort(new LockLostError(resource))
        options.onLockLost?.(...args)
      },
    })

    if (!token) {
      throw new Error(`Failed to acquire lock for resource ${resource}`)
    }

    try {
      return await fn(lost.signal)
    }
    finally {
      // An error here must not hide one thrown by `fn`; the lock runs out by itself
      await this.release(resource, token).catch((err) => {
        this.logger.warn(`Error releasing lock ${resource}: ${toError(err).message}`)
      })
    }
  }
}
