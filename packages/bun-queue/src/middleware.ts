import type { RedisClient } from 'bun'
import type { JobContract, JobMiddleware } from './job-base'
import { scriptLoader } from './commands'
import { createLogger } from './logger'
import { generateId, toError } from './utils'

const mwLogger = createLogger('middleware')

export class UniqueJobConflictError extends Error {
  constructor(jobName: string, uniqueId: string) {
    super(`Job ${jobName} with unique ID "${uniqueId}" is already queued or running`)
    this.name = 'UniqueJobConflictError'
  }
}

export class OverlappingJobError extends Error {
  constructor(key: string, readonly releaseAfterSeconds: number) {
    super(`Job is already running with overlapping key: ${key}`)
    this.name = 'OverlappingJobError'
  }
}

export class RateLimitExceededError extends Error {
  constructor(key: string, maxAttempts: number, decaySeconds: number) {
    super(`Rate limit exceeded for key "${key}" (${maxAttempts} per ${decaySeconds}s)`)
    this.name = 'RateLimitExceededError'
  }
}

export interface MiddlewareStack {
  through: (middleware: JobMiddleware[]) => this
  execute: (destination: (job: JobContract) => Promise<any>) => Promise<any>
}

export class JobMiddlewareStack implements MiddlewareStack {
  private middlewares: JobMiddleware[] = []
  private job: JobContract

  constructor(job: JobContract, middlewares: JobMiddleware[] = []) {
    this.job = job
    this.middlewares = [...middlewares]
  }

  through(middlewares: JobMiddleware[]): this {
    this.middlewares.push(...middlewares)
    return this
  }

  /**
   * Execute the middleware stack in order without mutable shared index state.
   */
  async execute(destination: (job: JobContract) => Promise<any>): Promise<any> {
    const runAt = async (index: number): Promise<any> => {
      if (index >= this.middlewares.length) {
        return destination(this.job)
      }
      const current = this.middlewares[index]
      let nextCalled = false
      return current.handle(this.job, async () => {
        if (nextCalled) {
          throw new Error('Middleware next() called more than once')
        }
        nextCalled = true
        return runAt(index + 1)
      })
    }

    return runAt(0)
  }
}

function getJobRedisContext(job: JobContract): { client: RedisClient, prefix: string } | null {
  const queue = job.job?.queue
  if (!queue?.redisClient) return null
  return {
    client: queue.redisClient,
    prefix: queue.prefix || 'queue',
  }
}

function getJobClassName(job: JobContract): string {
  const name = job.constructor?.name
  return name && name !== 'Object' ? name : 'job'
}

/**
 * Atomic Redis-backed fixed-window rate limiter middleware.
 */
export class RateLimitMiddleware implements JobMiddleware {
  private readonly key: string
  private readonly maxAttempts: number
  private readonly decaySeconds: number

  constructor(keyOrMax: string | number, maxOrDecay: number, decaySeconds: number = 60) {
    if (typeof keyOrMax === 'string') {
      this.key = keyOrMax
      this.maxAttempts = maxOrDecay
      this.decaySeconds = decaySeconds
    }
    else {
      this.key = 'default'
      this.maxAttempts = keyOrMax
      this.decaySeconds = maxOrDecay
    }
  }

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const ctx = getJobRedisContext(job)
    if (!ctx) {
      mwLogger.warn(`RateLimitMiddleware: no Redis client attached to job ${getJobClassName(job)}; bypassing`)
      return next()
    }

    const ttl = Math.max(1, Math.floor(this.decaySeconds))
    const key = `${ctx.prefix}:mw:ratelimit:${this.key}:${getJobClassName(job)}`

    const [allowed] = await scriptLoader.execCommand(
      ctx.client,
      'middlewareRateLimit',
      [key],
      [Math.max(1, Math.floor(this.maxAttempts)).toString(), ttl.toString()],
    ) as [number, number]

    if (Number(allowed) !== 1) {
      throw new RateLimitExceededError(this.key, this.maxAttempts, ttl)
    }

    return next()
  }
}

/**
 * Atomic Redis-backed unique job middleware using random lock tokens + compare-and-delete.
 */
export class UniqueJobMiddleware implements JobMiddleware {
  private readonly keyPrefix: string
  private readonly ttlSeconds: number

  constructor(keyPrefixOrTtl: string | number = 'unique', ttlSeconds: number = 3600) {
    if (typeof keyPrefixOrTtl === 'number') {
      this.keyPrefix = 'unique'
      this.ttlSeconds = keyPrefixOrTtl
    }
    else {
      this.keyPrefix = keyPrefixOrTtl
      this.ttlSeconds = ttlSeconds
    }
  }

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const uniqueId = job.uniqueId?.()
    if (!uniqueId) {
      return next()
    }

    const ctx = getJobRedisContext(job)
    if (!ctx) {
      mwLogger.warn(`UniqueJobMiddleware: no Redis client attached to job ${getJobClassName(job)}; bypassing`)
      return next()
    }

    const key = `${ctx.prefix}:mw:${this.keyPrefix}:${getJobClassName(job)}:${uniqueId}`
    const token = generateId()
    const ttlMs = Math.max(1000, Math.floor(this.ttlSeconds * 1000))

    const acquired = await ctx.client.send('SET', [key, token, 'NX', 'PX', ttlMs.toString()])
    if (acquired !== 'OK') {
      throw new UniqueJobConflictError(getJobClassName(job), uniqueId)
    }

    try {
      return await next()
    }
    finally {
      await scriptLoader.execCommand(ctx.client, 'lockRelease', [key], [token]).catch((err) => {
        mwLogger.warn(`UniqueJobMiddleware: failed to release key ${key}: ${toError(err).message}`)
      })
    }
  }
}

/**
 * Atomic Redis-backed throttle middleware (limits job runs to `max` per `everySeconds`).
 */
export class ThrottleMiddleware implements JobMiddleware {
  constructor(
    private max: number,
    private everySeconds: number = 60,
    private keyPrefix: string = 'throttle',
  ) {}

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const ctx = getJobRedisContext(job)
    if (!ctx) {
      mwLogger.warn(`ThrottleMiddleware: no Redis client attached to job ${getJobClassName(job)}; bypassing`)
      return next()
    }

    const ttl = Math.max(1, Math.floor(this.everySeconds))
    const key = `${ctx.prefix}:mw:${this.keyPrefix}:${getJobClassName(job)}`

    const [allowed] = await scriptLoader.execCommand(
      ctx.client,
      'middlewareRateLimit',
      [key],
      [Math.max(1, Math.floor(this.max)).toString(), ttl.toString()],
    ) as [number, number]

    if (Number(allowed) !== 1) {
      throw new RateLimitExceededError(key, this.max, ttl)
    }

    return next()
  }
}

/**
 * Atomic Redis-backed non-overlapping execution middleware.
 * Acquires a lock with a random token before running `next()` and releases it
 * immediately in `finally` via Lua compare-and-delete.
 */
export class WithoutOverlappingMiddleware implements JobMiddleware {
  private keyName?: string
  private releaseAfterSeconds = 0
  private expireAfterSeconds = 3600

  constructor(keyOrReleaseAfter?: string | number, expireAfterSeconds?: number) {
    if (typeof keyOrReleaseAfter === 'string') {
      this.keyName = keyOrReleaseAfter
      if (expireAfterSeconds !== undefined) {
        this.expireAfterSeconds = expireAfterSeconds
      }
    }
    else if (typeof keyOrReleaseAfter === 'number') {
      this.expireAfterSeconds = keyOrReleaseAfter
    }
  }

  releaseAfter(seconds: number): this {
    this.releaseAfterSeconds = Math.max(0, seconds)
    return this
  }

  expireAfter(seconds: number): this {
    this.expireAfterSeconds = Math.max(1, seconds)
    return this
  }

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const ctx = getJobRedisContext(job)
    if (!ctx) {
      mwLogger.warn(`WithoutOverlappingMiddleware: no Redis client attached to job ${getJobClassName(job)}; bypassing`)
      return next()
    }

    const identifier = this.keyName || job.uniqueId?.() || getJobClassName(job)
    const key = `${ctx.prefix}:mw:overlap:${getJobClassName(job)}:${identifier}`
    const token = generateId()
    const lockTtlMs = Math.max(1000, Math.floor(this.expireAfterSeconds * 1000))

    const acquired = await ctx.client.send('SET', [key, token, 'NX', 'PX', lockTtlMs.toString()])
    if (acquired !== 'OK') {
      throw new OverlappingJobError(key, this.releaseAfterSeconds)
    }

    try {
      return await next()
    }
    finally {
      await scriptLoader.execCommand(ctx.client, 'lockRelease', [key], [token]).catch((err) => {
        mwLogger.warn(`WithoutOverlappingMiddleware: failed to release lock ${key}: ${toError(err).message}`)
      })
    }
  }
}

/**
 * Skip job execution if the job belongs to a cancelled batch.
 */
export class SkipIfBatchCancelledMiddleware implements JobMiddleware {
  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const ctx = getJobRedisContext(job)
    const batchId = (job.job?.data as any)?.batchId
    if (ctx && batchId && job.job?.queue) {
      const status = await ctx.client.send('HGET', [`${job.job.queue.keyPrefix}:batch:${batchId}`, 'status'])
      if (status === 'cancelled') {
        mwLogger.debug(`Skipping job in cancelled batch ${batchId}`)
        return undefined
      }
    }
    return next()
  }
}

/**
 * Throttle repeated exceptions for a job class within a sliding decay window.
 */
export class ThrottlesExceptionsMiddleware implements JobMiddleware {
  constructor(
    private maxAttempts: number = 10,
    private decaySeconds: number = 60,
  ) {}

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const ctx = getJobRedisContext(job)
    if (!ctx) {
      return next()
    }

    const ttl = Math.max(1, Math.floor(this.decaySeconds))
    const key = `${ctx.prefix}:mw:exceptions:${getJobClassName(job)}`
    const current = Number(await ctx.client.get(key) ?? 0)
    if (current >= this.maxAttempts) {
      throw new RateLimitExceededError(key, this.maxAttempts, ttl)
    }

    try {
      return await next()
    }
    catch (err) {
      await scriptLoader.execCommand(
        ctx.client,
        'middlewareRateLimit',
        [key],
        [String(this.maxAttempts + 1), ttl.toString()],
      ).catch(() => {})
      throw err
    }
  }
}

/**
 * Skip job execution when a predicate evaluates to true.
 */
export class SkipIfMiddleware implements JobMiddleware {
  constructor(private condition: (job: JobContract) => boolean | Promise<boolean>) {}

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const shouldSkip = await this.condition(job)
    if (shouldSkip) {
      return undefined
    }
    return next()
  }
}

/**
 * Execute a callback whenever a job throws an error.
 */
export class FailureMiddleware implements JobMiddleware {
  constructor(private onFailure: (job: JobContract, error: Error) => void | Promise<void>) {}

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    try {
      return await next()
    }
    catch (error) {
      await this.onFailure(job, toError(error))
      throw error
    }
  }
}

// Aliases unifying the legacy `src/jobs/middleware.ts` names onto the real implementations
export const RateLimited: typeof RateLimitMiddleware = RateLimitMiddleware
export const WithoutOverlapping: typeof WithoutOverlappingMiddleware = WithoutOverlappingMiddleware
export const SkipIfBatchCancelled: typeof SkipIfBatchCancelledMiddleware = SkipIfBatchCancelledMiddleware
export const ThrottlesExceptions: typeof ThrottlesExceptionsMiddleware = ThrottlesExceptionsMiddleware

/**
 * Canonical middleware factory (replaces both legacy `middleware` and `Middleware` factories).
 */
export const middleware: {
  rateLimit: (keyOrMax: string | number, maxOrDecay: number, decaySeconds?: number) => RateLimitMiddleware
  rateLimited: (keyOrMax: string | number, maxOrDecay?: number, decaySeconds?: number) => RateLimitMiddleware
  unique: (keyPrefixOrTtl?: string | number, ttlSeconds?: number) => UniqueJobMiddleware
  throttle: (max: number, everySeconds?: number, keyPrefix?: string) => ThrottleMiddleware
  withoutOverlapping: (keyOrExpire?: string | number, expireAfterSeconds?: number) => WithoutOverlappingMiddleware
  skipIfBatchCancelled: () => SkipIfBatchCancelledMiddleware
  throttlesExceptions: (maxAttempts?: number, decaySeconds?: number) => ThrottlesExceptionsMiddleware
  skipIf: (condition: (job: JobContract) => boolean | Promise<boolean>) => SkipIfMiddleware
  onFailure: (onFailure: (job: JobContract, error: Error) => void | Promise<void>) => FailureMiddleware
} = {
  rateLimit: (keyOrMax: string | number, maxOrDecay: number, decaySeconds = 60) =>
    new RateLimitMiddleware(keyOrMax, maxOrDecay, decaySeconds),
  rateLimited: (keyOrMax: string | number, maxOrDecay = 60, decaySeconds = 60) =>
    new RateLimitMiddleware(keyOrMax, maxOrDecay, decaySeconds),
  unique: (keyPrefixOrTtl: string | number = 'unique', ttlSeconds = 3600) =>
    new UniqueJobMiddleware(keyPrefixOrTtl, ttlSeconds),
  throttle: (max: number, everySeconds = 60, keyPrefix = 'throttle') =>
    new ThrottleMiddleware(max, everySeconds, keyPrefix),
  withoutOverlapping: (keyOrExpire?: string | number, expireAfterSeconds?: number) =>
    new WithoutOverlappingMiddleware(keyOrExpire, expireAfterSeconds),
  skipIfBatchCancelled: () =>
    new SkipIfBatchCancelledMiddleware(),
  throttlesExceptions: (maxAttempts = 10, decaySeconds = 60) =>
    new ThrottlesExceptionsMiddleware(maxAttempts, decaySeconds),
  skipIf: (condition: (job: JobContract) => boolean | Promise<boolean>) =>
    new SkipIfMiddleware(condition),
  onFailure: (onFailure: (job: JobContract, error: Error) => void | Promise<void>) =>
    new FailureMiddleware(onFailure),
}

export const Middleware: typeof middleware = middleware
