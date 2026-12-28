import type { Job } from './job'
import type { Queue } from './queue'
import type { RateLimiter as RateLimiterOptions } from './types'
import { scriptLoader } from './commands'

export interface RateLimitResult {
  limited: boolean
  remaining: number
  resetIn: number
}

function getPropertyByPath(obj: unknown, path: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined
  if (!path.includes('.')) {
    return Object.hasOwn(obj, path) ? (obj as Record<string, unknown>)[path] : undefined
  }
  let cur: unknown = obj
  for (const segment of path.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
    if (!Object.hasOwn(cur, segment)) return undefined
    cur = (cur as Record<string, unknown>)[segment]
  }
  return cur
}

/**
 * Limits how often something happens. A queue with a `limiter` option uses one to space out the
 * starts of its jobs; `check()` and `checkByKey()` count uses of your own, separately from those.
 */
export class RateLimiter {
  queue: Queue
  options: RateLimiterOptions

  constructor(queue: Queue, options: RateLimiterOptions) {
    if (!Number.isFinite(options.max) || options.max < 1) {
      throw new Error('RateLimiter max must be at least 1')
    }
    if (!Number.isFinite(options.duration) || options.duration <= 0) {
      throw new Error('RateLimiter duration must be a positive number')
    }
    this.queue = queue
    this.options = options
  }

  private buildFullKey(identifier: string): string {
    return `${this.queue.getKey('limit')}:${identifier}`
  }

  private resolveIdentifier(data?: any): string {
    let identifier = this.queue.name

    if (this.options.keyPrefix && data !== undefined && data !== null) {
      if (typeof this.options.keyPrefix === 'function') {
        const keyValue = this.options.keyPrefix(data)
        if (keyValue !== undefined && keyValue !== null) {
          identifier = `${this.queue.name}:${String(keyValue)}`
        }
      }
      else {
        const keyValue = getPropertyByPath(data, this.options.keyPrefix)
        if (keyValue !== undefined && keyValue !== null) {
          identifier = `${this.queue.name}:${String(keyValue)}`
        }
      }
    }

    return identifier
  }

  private async runCheck(identifier: string, peekOnly: boolean): Promise<RateLimitResult> {
    const fullKey = this.buildFullKey(identifier)
    const now = Date.now()
    const memberId = `${now}:${crypto.randomUUID()}`

    const result = await scriptLoader.execCommand(
      this.queue.redisClient,
      'rateLimit',
      [fullKey],
      [
        this.options.max.toString(),
        Math.ceil(this.options.duration).toString(),
        now.toString(),
        memberId,
        peekOnly ? '1' : '0',
      ],
    )

    return {
      limited: Number(result[0]) === 1,
      remaining: Number(result[1]) || 0,
      resetIn: Number(result[2]) || 0,
    }
  }

  /**
   * Check and consume a rate-limit token.
   */
  async check(data?: any): Promise<RateLimitResult> {
    return this.runCheck(this.resolveIdentifier(data), false)
  }

  /**
   * Peek rate-limit status without consuming a token.
   */
  async peek(data?: any): Promise<RateLimitResult> {
    return this.runCheck(this.resolveIdentifier(data), true)
  }

  /**
   * Check and consume a rate-limit token for an explicit key.
   */
  async checkByKey(key: string): Promise<RateLimitResult> {
    return this.runCheck(`${this.queue.name}:${key}`, false)
  }

  /**
   * Peek rate-limit status for an explicit key without consuming a token.
   */
  async peekByKey(key: string): Promise<RateLimitResult> {
    return this.runCheck(`${this.queue.name}:${key}`, true)
  }

  /** The limit for claiming jobs, or undefined when every job has to be checked for its key. */
  get claimLimit(): { max: number, duration: number } | undefined {
    if (this.options.keyPrefix) return undefined
    return { max: Math.floor(this.options.max), duration: Math.ceil(this.options.duration) }
  }

  /**
   * Take a start for a claimed job. Returns 0 when it can start now, or the time to start it at.
   */
  async reserveStart(job: Job<any>): Promise<number> {
    const now = Date.now()
    const startAt = await this.nextStart(this.resolveIdentifier(job.data), job.id, now)
    if (startAt === 0) job.processedOn = now
    return startAt
  }

  /**
   * When a job would start if it was next, without taking the start: 0 for now.
   */
  async peekStart(data?: unknown, key?: string): Promise<number> {
    return this.nextStart(key ? `${this.queue.name}:${key}` : this.resolveIdentifier(data), '', Date.now())
  }

  private async nextStart(identifier: string, jobId: string, now: number): Promise<number> {
    return Number(await scriptLoader.execCommand(
      this.queue.redisClient,
      'reserveStart',
      [`${this.queue.getKey('limit-starts')}:${identifier}`, `${this.queue.getKey('limit-planned')}:${identifier}`, this.queue.getJobKey(jobId)],
      [
        jobId,
        Math.floor(this.options.max).toString(),
        Math.ceil(this.options.duration).toString(),
        now.toString(),
        `${jobId}:${crypto.randomUUID()}`,
      ],
    ))
  }
}
