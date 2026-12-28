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
  readonly releaseAfterSeconds?: number

  constructor(key: string, releaseAfterSeconds?: number) {
    super(`Job is already running with overlapping key: ${key}`)
    this.name = 'OverlappingJobError'
    this.releaseAfterSeconds = releaseAfterSeconds
  }
}

export class RateLimitExceededError extends Error {
  readonly releaseAfterSeconds?: number

  constructor(key: string, maxAttempts: number, decaySeconds: number, releaseAfterSeconds?: number) {
    super(`Rate limit exceeded for key "${key}" (${maxAttempts} per ${decaySeconds}s)`)
    this.name = 'RateLimitExceededError'
    this.releaseAfterSeconds = releaseAfterSeconds
  }
}

export class CircuitOpenError extends Error {
  readonly releaseAfterSeconds?: number

  constructor(key: string, releaseAfterSeconds?: number) {
    super(`Circuit breaker is open for key "${key}"`)
    this.name = 'CircuitOpenError'
    this.releaseAfterSeconds = releaseAfterSeconds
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

export type MiddlewareKeyResolver = string | ((job: JobContract) => string)

function resolveMiddlewareKey(resolver: MiddlewareKeyResolver | undefined, job: JobContract, fallback: string): string {
  if (!resolver) return fallback
  return typeof resolver === 'function' ? (resolver(job) || fallback) : resolver
}

/**
 * Atomic Redis-backed fixed-window rate limiter middleware.
 * Supports static keys OR dynamic per-job key resolvers `(job) => string`.
 *
 * A job over the limit goes back to the queue until the window ends, without using up an attempt.
 */
export class RateLimitMiddleware implements JobMiddleware {
  private readonly key: MiddlewareKeyResolver
  private readonly maxAttempts: number
  private readonly decaySeconds: number
  /** null: don't release */
  private releaseSeconds?: number | null

  constructor(keyOrMax: MiddlewareKeyResolver | number, maxOrDecay: number, decaySeconds: number = 60) {
    if (typeof keyOrMax === 'string' || typeof keyOrMax === 'function') {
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

  releaseAfter(seconds: number): this {
    this.releaseSeconds = Math.max(0, seconds)
    return this
  }

  /** Let a job over the limit fail its attempt instead. */
  dontRelease(): this {
    this.releaseSeconds = null
    return this
  }

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const ctx = getJobRedisContext(job)
    if (!ctx) {
      mwLogger.warn(`RateLimitMiddleware: no Redis client attached to job ${getJobClassName(job)}; bypassing`)
      return next()
    }

    const ttl = Math.max(1, Math.floor(this.decaySeconds))
    const resolvedKey = resolveMiddlewareKey(this.key, job, 'default')
    const key = `${ctx.prefix}:mw:ratelimit:${resolvedKey}:${getJobClassName(job)}`

    const [allowed, , resetMs] = await scriptLoader.execCommand(
      ctx.client,
      'middlewareRateLimit',
      [key],
      [Math.max(1, Math.floor(this.maxAttempts)).toString(), ttl.toString()],
    ) as [number, number, number]

    if (Number(allowed) !== 1) {
      const release = this.releaseSeconds === undefined ? Number(resetMs) / 1000 : this.releaseSeconds ?? undefined
      throw new RateLimitExceededError(resolvedKey, this.maxAttempts, ttl, release)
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

    const uniqueFor = (job as { uniqueFor?: number }).uniqueFor
    const effectiveTtlSeconds = uniqueFor && uniqueFor > 0 ? uniqueFor : this.ttlSeconds
    const key = `${ctx.prefix}:mw:${this.keyPrefix}:${getJobClassName(job)}:${uniqueId}`
    const token = generateId()
    const ttlMs = Math.max(1000, Math.floor(effectiveTtlSeconds * 1000))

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
export class ThrottleMiddleware extends RateLimitMiddleware {
  constructor(max: number, everySeconds: number = 60, keyPrefix: MiddlewareKeyResolver = 'throttle') {
    super(keyPrefix, max, everySeconds)
  }
}

/**
 * Atomic Redis-backed non-overlapping execution middleware. A job that has to wait for another
 * goes back to the queue for a second, or `releaseAfter()`, without using up an attempt.
 * Supports dynamic `(job) => string` keys, optional lock auto-extension for long jobs,
 * and immediate Lua compare-and-delete release in `finally`.
 */
export class WithoutOverlappingMiddleware implements JobMiddleware {
  private keyName?: MiddlewareKeyResolver
  private releaseAfterSeconds?: number | null = 1
  private expireAfterSeconds = 3600
  private autoExtendEnabled = false

  constructor(keyOrExpireAfter?: MiddlewareKeyResolver | number, expireAfterSeconds?: number) {
    if (typeof keyOrExpireAfter === 'string' || typeof keyOrExpireAfter === 'function') {
      this.keyName = keyOrExpireAfter
      if (expireAfterSeconds !== undefined) {
        this.expireAfterSeconds = expireAfterSeconds
      }
    }
    else if (typeof keyOrExpireAfter === 'number') {
      this.expireAfterSeconds = keyOrExpireAfter
    }
  }

  releaseAfter(seconds: number): this {
    this.releaseAfterSeconds = Math.max(0, seconds)
    return this
  }

  /** Let a job that would have to wait fail its attempt instead. */
  dontRelease(): this {
    this.releaseAfterSeconds = null
    return this
  }

  expireAfter(seconds: number): this {
    this.expireAfterSeconds = Math.max(1, seconds)
    return this
  }

  withAutoExtend(enabled = true): this {
    this.autoExtendEnabled = enabled
    return this
  }

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const ctx = getJobRedisContext(job)
    if (!ctx) {
      mwLogger.warn(`WithoutOverlappingMiddleware: no Redis client attached to job ${getJobClassName(job)}; bypassing`)
      return next()
    }

    const fallbackId = job.uniqueId?.() || getJobClassName(job)
    const identifier = resolveMiddlewareKey(this.keyName, job, fallbackId)
    const key = `${ctx.prefix}:mw:overlap:${getJobClassName(job)}:${identifier}`
    const token = generateId()
    const lockTtlMs = Math.max(1000, Math.floor(this.expireAfterSeconds * 1000))

    const acquired = await ctx.client.send('SET', [key, token, 'NX', 'PX', lockTtlMs.toString()])
    if (acquired !== 'OK') {
      throw new OverlappingJobError(key, this.releaseAfterSeconds ?? undefined)
    }

    let extendTimer: ReturnType<typeof setInterval> | null = null
    if (this.autoExtendEnabled) {
      const intervalMs = Math.max(250, Math.floor(lockTtlMs / 2))
      let extending = false
      extendTimer = setInterval(() => {
        if (extending) return
        extending = true
        scriptLoader.execCommand(ctx.client, 'lockExtend', [key], [token, lockTtlMs.toString()])
          .catch(() => {})
          .finally(() => { extending = false })
      }, intervalMs)
      if (typeof extendTimer.unref === 'function') extendTimer.unref()
    }

    try {
      return await next()
    }
    finally {
      if (extendTimer) {
        clearInterval(extendTimer)
        extendTimer = null
      }
      await scriptLoader.execCommand(ctx.client, 'lockRelease', [key], [token]).catch((err) => {
        mwLogger.warn(`WithoutOverlappingMiddleware: failed to release lock ${key}: ${toError(err).message}`)
      })
    }
  }
}

/**
 * Skip job execution if the job belongs to a cancelled batch (works for both `Bus.batch`
 * across multiple queues via persisted `batchKey`, and `BatchProcessor`).
 */
export class SkipIfBatchCancelledMiddleware implements JobMiddleware {
  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const ctx = getJobRedisContext(job)
    const jobData = job.job?.data as any
    const batchId = (job as { batchId?: string }).batchId
      || jobData?.batchId
      || jobData?.payload?.batchId
    const explicitBatchKey = typeof jobData?.batchKey === 'string' ? jobData.batchKey : null

    if (ctx && (batchId || explicitBatchKey)) {
      const checks: Promise<any>[] = []
      if (explicitBatchKey) {
        checks.push(ctx.client.send('HGET', [explicitBatchKey, 'status']))
      }
      if (batchId && job.job?.queue) {
        const defaultBusKey = `${job.job.queue.keyPrefix}:bus-batch:${batchId}`
        if (defaultBusKey !== explicitBatchKey) {
          checks.push(ctx.client.send('HGET', [defaultBusKey, 'status']))
        }
        checks.push(ctx.client.send('HGET', [`${job.job.queue.keyPrefix}:batch:${batchId}`, 'status']))
      }
      const statuses = await Promise.all(checks)
      if (statuses.some(s => s === 'cancelled')) {
        mwLogger.debug(`Skipping job in cancelled batch ${batchId || explicitBatchKey}`)
        return undefined
      }
    }
    return next()
  }
}

/**
 * Pause a job class after `maxAttempts` exceptions within `decaySeconds`: its jobs go back to the
 * queue until the window ends, or for `backoff()` seconds, without using up an attempt.
 */
export class ThrottlesExceptionsMiddleware implements JobMiddleware {
  private releaseSeconds?: number

  constructor(
    private maxAttempts: number = 10,
    private decaySeconds: number = 60,
  ) {}

  backoff(seconds: number): this {
    this.releaseSeconds = Math.max(0, seconds)
    return this
  }

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const ctx = getJobRedisContext(job)
    if (!ctx) {
      return next()
    }

    const ttl = Math.max(1, Math.floor(this.decaySeconds))
    const key = `${ctx.prefix}:mw:exceptions:${getJobClassName(job)}`
    const current = Number(await ctx.client.get(key) ?? 0)
    if (current >= this.maxAttempts) {
      const resetMs = Number(await ctx.client.send('PTTL', [key]))
      throw new RateLimitExceededError(key, this.maxAttempts, ttl, this.releaseSeconds ?? Math.max(0, resetMs) / 1000)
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
 * Redis-backed circuit breaker middleware with half-open single-probe protection:
 * opens after `failureThreshold` failures within `windowSeconds`, cools down for
 * `cooldownSeconds`, and then admits a single half-open probe before fully closing.
 */
export class CircuitBreakerMiddleware implements JobMiddleware {
  private releaseSeconds?: number

  constructor(
    private readonly keyName: MiddlewareKeyResolver,
    private readonly failureThreshold = 5,
    private readonly cooldownSeconds = 30,
    private readonly windowSeconds = 60,
  ) {}

  releaseAfter(seconds: number): this {
    this.releaseSeconds = Math.max(0, seconds)
    return this
  }

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const ctx = getJobRedisContext(job)
    if (!ctx) return next()

    const resolvedName = resolveMiddlewareKey(this.keyName, job, getJobClassName(job))
    const baseKey = `${ctx.prefix}:mw:cb:${resolvedName}`
    const openKey = `${baseKey}:open`
    const halfOpenKey = `${baseKey}:half-open`
    const probeLockKey = `${baseKey}:probe`
    const failKey = `${baseKey}:failures`

    if (await ctx.client.exists(openKey)) {
      throw new CircuitOpenError(resolvedName, this.releaseSeconds ?? this.cooldownSeconds)
    }

    let isHalfOpenProbe = false
    let probeToken: string | null = null
    if (await ctx.client.exists(halfOpenKey)) {
      probeToken = generateId()
      const probeTtlMs = Math.max(1000, Math.floor(this.cooldownSeconds * 1000))
      const acquired = await ctx.client.send('SET', [probeLockKey, probeToken, 'NX', 'PX', probeTtlMs.toString()])
      if (acquired !== 'OK') {
        throw new CircuitOpenError(resolvedName, this.releaseSeconds ?? Math.max(1, Math.floor(this.cooldownSeconds / 2)))
      }
      isHalfOpenProbe = true
    }

    try {
      const result = await next()
      await ctx.client.del(failKey, halfOpenKey).catch(() => {})
      return result
    }
    catch (err) {
      try {
        if (isHalfOpenProbe) {
          // Probe failed: immediately re-open the circuit
          const cooldownMs = Math.max(1000, Math.floor(this.cooldownSeconds * 1000))
          await ctx.client.send('SET', [openKey, '1', 'PX', cooldownMs.toString()])
          await ctx.client.send('SET', [halfOpenKey, '1', 'PX', String(cooldownMs * 2)])
        }
        else {
          const [, failures] = await scriptLoader.execCommand(
            ctx.client,
            'middlewareRateLimit',
            [failKey],
            [String(this.failureThreshold + 1), String(Math.max(1, Math.floor(this.windowSeconds)))],
          ) as [number, number]

          if (Number(failures) >= this.failureThreshold) {
            const cooldownMs = Math.max(1000, Math.floor(this.cooldownSeconds * 1000))
            await ctx.client.send('SET', [openKey, '1', 'PX', cooldownMs.toString()])
            // Keep half-open sentinel alive past openKey so the first caller after cooldown acquires the single probe lock
            await ctx.client.send('SET', [halfOpenKey, '1', 'PX', String(cooldownMs * 2)])
          }
        }
      }
      catch (redisErr) {
        mwLogger.warn(`CircuitBreakerMiddleware(${resolvedName}): failed to update circuit state: ${toError(redisErr).message}`)
      }
      throw err
    }
    finally {
      if (probeToken) {
        await scriptLoader.execCommand(ctx.client, 'lockRelease', [probeLockKey], [probeToken]).catch(() => {})
      }
    }
  }
}

/**
 * Structured logging middleware recording job start, completion duration, and errors.
 */
export class LoggingMiddleware implements JobMiddleware {
  constructor(private readonly onLog?: (entry: { job: string, jobId?: string, status: 'start' | 'completed' | 'failed', durationMs?: number, error?: string }) => void) {}

  async handle(job: JobContract, next: () => Promise<any>): Promise<any> {
    const name = getJobClassName(job)
    const jobId = job.job?.id
    const start = Date.now()
    this.onLog?.({ job: name, jobId, status: 'start' })
    mwLogger.debug(`Starting job ${name}${jobId ? ` (${jobId})` : ''}`)

    try {
      const result = await next()
      const durationMs = Date.now() - start
      this.onLog?.({ job: name, jobId, status: 'completed', durationMs })
      mwLogger.debug(`Completed job ${name}${jobId ? ` (${jobId})` : ''} in ${durationMs}ms`)
      return result
    }
    catch (err) {
      const durationMs = Date.now() - start
      const message = toError(err).message
      this.onLog?.({ job: name, jobId, status: 'failed', durationMs, error: message })
      mwLogger.warn(`Failed job ${name}${jobId ? ` (${jobId})` : ''} after ${durationMs}ms: ${message}`)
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

export const RateLimited: typeof RateLimitMiddleware = RateLimitMiddleware
export const WithoutOverlapping: typeof WithoutOverlappingMiddleware = WithoutOverlappingMiddleware
export const SkipIfBatchCancelled: typeof SkipIfBatchCancelledMiddleware = SkipIfBatchCancelledMiddleware
export const ThrottlesExceptions: typeof ThrottlesExceptionsMiddleware = ThrottlesExceptionsMiddleware
export const CircuitBreaker: typeof CircuitBreakerMiddleware = CircuitBreakerMiddleware

/**
 * Canonical middleware factory.
 */
export const middleware: {
  rateLimit: (keyOrMax: MiddlewareKeyResolver | number, maxOrDecay: number, decaySeconds?: number) => RateLimitMiddleware
  rateLimited: (keyOrMax: MiddlewareKeyResolver | number, maxOrDecay?: number, decaySeconds?: number) => RateLimitMiddleware
  unique: (keyPrefixOrTtl?: string | number, ttlSeconds?: number) => UniqueJobMiddleware
  throttle: (max: number, everySeconds?: number, keyPrefix?: MiddlewareKeyResolver) => ThrottleMiddleware
  withoutOverlapping: (keyOrExpire?: MiddlewareKeyResolver | number, expireAfterSeconds?: number) => WithoutOverlappingMiddleware
  skipIfBatchCancelled: () => SkipIfBatchCancelledMiddleware
  throttlesExceptions: (maxAttempts?: number, decaySeconds?: number) => ThrottlesExceptionsMiddleware
  circuitBreaker: (keyName: MiddlewareKeyResolver, failureThreshold?: number, cooldownSeconds?: number, windowSeconds?: number) => CircuitBreakerMiddleware
  logging: (onLog?: (entry: { job: string, jobId?: string, status: 'start' | 'completed' | 'failed', durationMs?: number, error?: string }) => void) => LoggingMiddleware
  skipIf: (condition: (job: JobContract) => boolean | Promise<boolean>) => SkipIfMiddleware
  onFailure: (onFailure: (job: JobContract, error: Error) => void | Promise<void>) => FailureMiddleware
} = {
  rateLimit: (keyOrMax: MiddlewareKeyResolver | number, maxOrDecay: number, decaySeconds = 60) =>
    new RateLimitMiddleware(keyOrMax, maxOrDecay, decaySeconds),
  rateLimited: (keyOrMax: MiddlewareKeyResolver | number, maxOrDecay = 60, decaySeconds = 60) =>
    new RateLimitMiddleware(keyOrMax, maxOrDecay, decaySeconds),
  unique: (keyPrefixOrTtl: string | number = 'unique', ttlSeconds = 3600) =>
    new UniqueJobMiddleware(keyPrefixOrTtl, ttlSeconds),
  throttle: (max: number, everySeconds = 60, keyPrefix: MiddlewareKeyResolver = 'throttle') =>
    new ThrottleMiddleware(max, everySeconds, keyPrefix),
  withoutOverlapping: (keyOrExpire?: MiddlewareKeyResolver | number, expireAfterSeconds?: number) =>
    new WithoutOverlappingMiddleware(keyOrExpire, expireAfterSeconds),
  skipIfBatchCancelled: () =>
    new SkipIfBatchCancelledMiddleware(),
  throttlesExceptions: (maxAttempts = 10, decaySeconds = 60) =>
    new ThrottlesExceptionsMiddleware(maxAttempts, decaySeconds),
  circuitBreaker: (keyName: MiddlewareKeyResolver, failureThreshold = 5, cooldownSeconds = 30, windowSeconds = 60) =>
    new CircuitBreakerMiddleware(keyName, failureThreshold, cooldownSeconds, windowSeconds),
  logging: onLog =>
    new LoggingMiddleware(onLog),
  skipIf: (condition: (job: JobContract) => boolean | Promise<boolean>) =>
    new SkipIfMiddleware(condition),
  onFailure: (onFailure: (job: JobContract, error: Error) => void | Promise<void>) =>
    new FailureMiddleware(onFailure),
}

export const Middleware: typeof middleware = middleware
