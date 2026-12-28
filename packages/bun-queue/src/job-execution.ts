import type { Logger } from './logger'
import type { Queue } from './queue'
import type { BackoffOptions, DeadLetterQueueOptions } from './types'
import { scriptLoader } from './commands'
import {
  JobCancelledError,
  JobDependencyError,
  JobExpiredError,
  JobLeaseLostError,
  JobManualFailError,
  JobManualReleaseError,
  JobTimeoutError,
  WorkerShutdownError,
} from './errors'
import { Job } from './job'
import { backoffDelay, generateId, normalizeHash, toError } from './utils'

/** Attempts of a job when neither it, its queue nor the worker sets a number. */
export const DEFAULT_ATTEMPTS = 3

/** Time between the attempts of a job when neither it, its queue nor the worker sets one. */
export const DEFAULT_BACKOFF: BackoffOptions = { type: 'exponential', delay: 1000 }

export interface JobExecutionOptions<T = any> {
  leaseToken: string
  claimedAt: number
  /** Runs the job. Must settle once `signal` aborts; see `untilAborted`. */
  handler: (job: Job<T>, signal: AbortSignal) => Promise<any>
  logger: Logger
  /** Where the worker finds the controllers of the jobs it is running, to stop them. */
  controllers: Set<AbortController>
  /** Attempts for a job that sets none (default: `DEFAULT_ATTEMPTS`). */
  defaultAttempts?: number
  /** Timeout in ms for a job that sets none. */
  defaultTimeout?: number | ((job: Job<T>) => number | undefined)
  /** Delay in ms between the attempts of a job without a backoff (default: `DEFAULT_BACKOFF`). */
  defaultRetryDelay?: number
  onStart?: (job: Job<T>) => void
}

export type JobOutcome<T = any> =
  | { status: 'completed', job: Job<T>, result: any }
  /** Back in the queue for another attempt. */
  | { status: 'retrying', job: Job<T>, error: Error }
  | { status: 'failed', job: Job<T>, error: Error }
  /** Nothing to report: the job was removed or belongs to another worker by now. */
  | { status: 'skipped' }

const SKIPPED = { status: 'skipped' } as const

/** How long a stopping worker waits for the jobs it aborted to be back in the queue. */
const REQUEUE_GRACE_MS = 5000

function claimLimitKey(queue: Queue<any>): string {
  return `${queue.getKey('limit-starts')}:${queue.name}`
}

/**
 * Promote due delayed jobs, then claim up to `count` jobs under one lease token, fewer if the queue has a rate limit.
 */
export async function claimJobs(queue: Queue<any>, count: number): Promise<{ ids: string[], leaseToken: string, claimedAt: number }> {
  const leaseToken = generateId()
  const claimedAt = Date.now()
  const limit = queue.limiter?.claimLimit
  const ids = await scriptLoader.execCommand(
    queue.redisClient,
    'promoteAndClaim',
    [
      queue.getKey('delayed'),
      queue.getKey('waiting'),
      queue.getKey('active'),
      queue.getKey('meta:paused'),
      queue.getKey('active-leases'),
      queue.getKey('prioritized'),
      queue.getKey('delayed-priorities'),
      queue.getKey('priority-seq'),
      claimLimitKey(queue),
    ],
    [count.toString(), claimedAt.toString(), leaseToken, '100', limit ? String(limit.max) : '', limit ? String(limit.duration) : ''],
  ) as string[] | null
  return { ids: ids ?? [], leaseToken, claimedAt }
}

/**
 * How long a worker that found no jobs in `queues` can wait before it looks again (ms): until a
 * job is due or the rate limit allows one. It is woken for new jobs, but looks at least every
 * `longest` ms, in case a message was lost. Null if it is not woken, and so has to poll.
 */
export async function idleTime(queues: Iterable<Queue<any>>, longest = 1000): Promise<number | null> {
  const all = [...queues]
  if (!all.every(queue => queue.noticesWork)) return null
  const waits = await Promise.all(all.flatMap((queue) => {
    const firstScore = async (key: string): Promise<number> => {
      const first = await queue.redisClient.send('ZRANGE', [key, '0', '0', 'WITHSCORES']) as unknown[]
      const score = first.flat()[1]
      return score === undefined ? Number.POSITIVE_INFINITY : Number(score)
    }
    const now = Date.now()
    const limit = queue.limiter?.claimLimit
    return [
      firstScore(queue.getKey('delayed')).then(due => due - now),
      ...limit ? [firstScore(claimLimitKey(queue)).then(start => start + limit.duration - now)] : [],
    ]
  }))
  return Math.max(1, Math.min(longest, ...waits))
}

/** Whether all of `work` settled within `ms`. */
async function settledWithin(work: Iterable<Promise<unknown>>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, ms, false)
  })
  try {
    return await Promise.race([Promise.allSettled(work).then(() => true), expired])
  }
  finally {
    clearTimeout(timer)
  }
}

/**
 * Let running jobs finish for up to `timeout` ms, then abort the rest and wait until they are
 * back in the queue. The caller may close the Redis client afterwards.
 */
export async function drainRunningJobs(
  running: Iterable<Promise<unknown>>,
  controllers: Set<AbortController>,
  timeout: number,
  logger: Logger,
): Promise<void> {
  const work = [...running]
  if (work.length === 0 || await settledWithin(work, timeout)) return
  logger.warn(`Shutdown timed out; returning ${controllers.size} running jobs to the queue`)
  for (const controller of controllers) controller.abort(new WorkerShutdownError())
  if (!await settledWithin(work, REQUEUE_GRACE_MS)) {
    logger.error('Some jobs could not be returned to the queue; the stalled job checker will recover them')
  }
}

/**
 * Repeat a Redis write through connection trouble for as long as the job's lease can last.
 * The handler already ran by the time most of these happen, so giving up means running it again.
 */
async function persist<R>(leaseMs: number, logger: Logger, write: () => Promise<R>): Promise<R> {
  const deadline = Date.now() + leaseMs
  for (let delay = 50; ; delay = Math.min(delay * 2, 1000)) {
    try {
      return await write()
    }
    catch (err) {
      if (Date.now() + delay >= deadline) throw err
      logger.warn(`Redis write failed, trying again in ${delay}ms: ${toError(err).message}`)
      await Bun.sleep(delay)
    }
  }
}

/**
 * Settle with `work`, or reject with the abort reason as soon as `signal` aborts.
 */
export function untilAborted<R>(signal: AbortSignal | undefined, work: Promise<R>): Promise<R> {
  if (!signal) return work
  return new Promise<R>((resolve, reject) => {
    const onAbort = (): void => reject(toError(signal.reason))
    if (signal.aborted) onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function deadLetterSettings(job: Job<any>): { enabled: boolean, maxRetries?: number, perJob?: DeadLetterQueueOptions } {
  const own = job.opts.deadLetter
  const defaults = job.queue.getDefaultDeadLetterOptions()
  const perJob = typeof own === 'object' && own !== null ? own : undefined
  return {
    enabled: own === undefined ? Boolean(defaults?.enabled) : perJob ? perJob.enabled !== false : Boolean(own),
    maxRetries: perJob?.maxRetries ?? defaults?.maxRetries,
    perJob,
  }
}

/** Whether `error` puts the job back in the queue without using up an attempt. */
function releaseDelay(error: Error): number | undefined {
  const seconds = (error as { releaseAfterSeconds?: unknown }).releaseAfterSeconds
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds * 1000) : undefined
}

/**
 * Whether the job will not be tried again after failing with `error`.
 */
export function isFinalFailure(job: Job<any>, error: Error, defaultAttempts: number = DEFAULT_ATTEMPTS): boolean {
  if (releaseDelay(error) !== undefined || error instanceof JobLeaseLostError) return false
  if (error instanceof JobManualFailError || (error as { isTerminal?: boolean }).isTerminal) return true

  const deadLetter = deadLetterSettings(job)
  const attempts = job.opts.attempts ?? defaultAttempts
  const allowed = deadLetter.enabled && deadLetter.maxRetries !== undefined
    ? Math.min(attempts, deadLetter.maxRetries)
    : attempts
  return job.attemptsMade + 1 >= allowed
}

/**
 * Run one claimed job from start to finish: every worker goes through here, so leases,
 * heartbeats, timeouts, cancellation, hooks, retries and dead-lettering behave the same.
 * Never rejects.
 */
export async function executeJob<T>(queue: Queue<T>, jobId: string, options: JobExecutionOptions<T>): Promise<JobOutcome<T>> {
  const { leaseToken, claimedAt, logger } = options
  let job: Job<T> | null = null
  try {
    const raw = await persist(queue.stalledThreshold, logger, () => scriptLoader.execCommand(
      queue.redisClient,
      'startJob',
      [queue.getJobKey(jobId), queue.getKey('active'), queue.getKey('active-leases')],
      [jobId, leaseToken, claimedAt.toString()],
    ))
    if (raw === null || raw === undefined) return SKIPPED
    if (raw === 'LEASE_LOST') {
      logger.warn(`Lease lost before starting job ${jobId}`)
      return SKIPPED
    }

    if (raw === 'EXPIRED' || raw === 'CANCELLED' || raw === 'DEPENDENCY_FAILED') {
      job = await queue.getJob(jobId)
      if (!job) return SKIPPED
      job.leaseToken = leaseToken
      const error = raw === 'EXPIRED'
        ? new JobExpiredError(jobId)
        : raw === 'CANCELLED'
          ? new JobCancelledError(await job.getCancelReason())
          : new JobDependencyError(await queue.redisClient.send('HGET', [queue.getJobKey(jobId), 'dependencyFailed']))
      return await settleFailure(job, error, options)
    }

    const fields = normalizeHash(raw)
    const claimed = new Job<T>(queue, jobId)
    if (!fields || !claimed.hydrateFromHash(fields)) return SKIPPED
    job = claimed
    job.leaseToken = leaseToken
    job.processedOn = claimedAt
    job.heartbeatAt = claimedAt
    if (queue.limiter && !queue.limiter.claimLimit) {
      const startAt = await queue.limiter.reserveStart(jobId, job.data)
      if (startAt > 0) {
        if (await job.moveToDelayedRetry(new Error('Rate limited'), startAt, leaseToken, true)) {
          queue.events.emitJobDelayed(jobId, Math.max(0, startAt - Date.now()))
        }
        return SKIPPED
      }
    }
    queue.events.emitJobActive(jobId)
    options.onStart?.(job)
  }
  catch (err) {
    // The lease stays in place, so the stalled job checker hands the job out again
    logger.error(`Could not start job ${jobId}: ${toError(err).message}`)
    return SKIPPED
  }

  const controller = new AbortController()
  job.signal = controller.signal
  options.controllers.add(controller)
  queue.runningJobs.set(jobId, controller)
  const stopHeartbeat = startHeartbeat(job, controller, logger)
  try {
    return await runAndSettle(job, controller, options)
  }
  catch (err) {
    logger.error(`Could not record the outcome of job ${jobId}: ${toError(err).message}`)
    return SKIPPED
  }
  finally {
    stopHeartbeat()
    options.controllers.delete(controller)
    if (queue.runningJobs.get(jobId) === controller) queue.runningJobs.delete(jobId)
  }
}

async function runAndSettle<T>(job: Job<T>, controller: AbortController, options: JobExecutionOptions<T>): Promise<JobOutcome<T>> {
  const { queue } = job
  const { logger } = options
  const hooks = queue.getHooks()
  const trace = (job.traceparent || job.tracestate)
    ? { traceparent: job.traceparent, tracestate: job.tracestate }
    : undefined
  const runHook = async (name: string, call: () => unknown): Promise<void> => {
    try {
      await call()
    }
    catch (err) {
      logger.warn(`${name} hook error for job ${job.id}: ${toError(err).message}`)
    }
  }

  await runHook('onBeforeProcess', () => hooks?.onBeforeProcess?.({ job, queue: queue.name, trace }))
  await queue.onJobStarted(job)

  const { defaultTimeout } = options
  const timeout = Number(job.opts.timeout ?? (typeof defaultTimeout === 'function' ? defaultTimeout(job) : defaultTimeout))
  const timer = Number.isFinite(timeout) && timeout > 0
    ? setTimeout(() => controller.abort(new JobTimeoutError(timeout)), timeout)
    : undefined
  timer?.unref?.()

  const startedAt = Date.now()
  let result: any
  try {
    result = await options.handler(job, controller.signal)
  }
  catch (err) {
    const error = toError(err)
    await runHook('onError', () => hooks?.onError?.({
      job,
      queue: queue.name,
      error,
      durationMs: Date.now() - startedAt,
      trace,
    }))
    return settleFailure(job, error, options)
  }
  finally {
    clearTimeout(timer)
  }

  if (!await complete(job, result, options)) {
    logger.debug(`Skipped completion of job ${job.id} (removed, or its lease was lost)`)
    return SKIPPED
  }
  await runHook('onAfterProcess', () => hooks?.onAfterProcess?.({
    job,
    queue: queue.name,
    result,
    durationMs: Date.now() - startedAt,
    trace,
  }))
  await queue.onJobCompleted(job).catch((err) => {
    logger.error(`Error after completing job ${job.id}: ${toError(err).message}`)
  })
  return { status: 'completed', job, result }
}

async function complete<T>(job: Job<T>, result: any, { leaseToken, logger }: JobExecutionOptions<T>): Promise<boolean> {
  let writes = 0
  const moved = await persist(job.leaseDuration, logger, () => {
    writes++
    return job.moveToCompleted(result, leaseToken)
  })
  if (moved || writes === 1) return moved
  // An earlier write may have gone through although its reply was lost
  const state = await job.getState()
  return state === 'completed' || (state === 'unknown' && Boolean(job.opts.removeOnComplete))
}

/**
 * Put a job whose run ended in `error` back in the queue, or fail it for good.
 */
async function settleFailure<T>(job: Job<T>, error: Error, options: JobExecutionOptions<T>): Promise<JobOutcome<T>> {
  const { queue } = job
  const { leaseToken, logger } = options
  if (error instanceof JobLeaseLostError) {
    logger.warn(error.message)
    return SKIPPED
  }

  const retryAfter = async (delayMs: number, preserveAttempt: boolean): Promise<JobOutcome<T>> => {
    const moved = await persist(job.leaseDuration, logger, () => delayMs > 0
      ? job.moveToDelayedRetry(error, Date.now() + delayMs, leaseToken, preserveAttempt)
      : job.retryImmediately(error, leaseToken, preserveAttempt))
    if (!moved) return SKIPPED
    if (delayMs > 0) queue.events.emitJobDelayed(job.id, delayMs)
    if (!preserveAttempt) queue.events.emitJobRetried(job.id, job.attemptsMade)
    return { status: 'retrying', job, error }
  }

  const releaseMs = releaseDelay(error)
  if (releaseMs !== undefined) {
    logger.debug(`Released job ${job.id}: ${error.message}`)
    return retryAfter(releaseMs, true)
  }

  if (!isFinalFailure(job, error, options.defaultAttempts)) {
    if (error instanceof JobManualReleaseError) return retryAfter(error.releaseDelayMs, false)
    logger.warn(`Job ${job.id} failed and will be retried: ${error.message}`)
    return retryAfter(
      job.opts.backoff === undefined && options.defaultRetryDelay !== undefined
        ? options.defaultRetryDelay
        : backoffDelay(job.opts.backoff ?? DEFAULT_BACKOFF, job.attemptsMade + 1),
      false,
    )
  }

  if (!await persist(job.leaseDuration, logger, () => job.moveToFailed(error, undefined, leaseToken))) {
    logger.debug(`Skipped failing job ${job.id} (removed, or its lease was lost)`)
    return SKIPPED
  }
  logger.error(`Job ${job.id} failed: ${error.message}`)
  await afterFailure(job, error, logger)
  return { status: 'failed', job, error }
}

/**
 * What follows once a job is among the failed ones: its schedule goes on, and it is
 * dead-lettered if that is on.
 */
export async function afterFailure(job: Job<any>, error: Error, logger: Logger): Promise<void> {
  const { queue } = job
  await queue.onJobFailed(job).catch((err) => {
    logger.error(`Error after failing job ${job.id}: ${toError(err).message}`)
  })

  const deadLetter = deadLetterSettings(job)
  // Cancelled and expired jobs were dropped on purpose
  if (!deadLetter.enabled || error instanceof JobCancelledError || error instanceof JobExpiredError) return
  // Uses the in-memory job, so this works even when `removeOnFail` already deleted its hash
  await queue.moveJobToDeadLetter(job, `Failed after ${job.attemptsMade} attempts: ${error.message}`, deadLetter.perJob).catch((err) => {
    logger.error(`Could not dead-letter job ${job.id}: ${toError(err).message}`)
  })
}

/**
 * Renew the job's lease three times per stall threshold until stopped, aborting the job
 * when it was cancelled or its lease is gone.
 */
function startHeartbeat(job: Job<any>, controller: AbortController, logger: Logger): () => void {
  let inFlight = false
  const timer = setInterval(() => {
    if (inFlight) return
    inFlight = true
    job.heartbeatStatus(job.leaseToken).then(async (status) => {
      if (status === 'alive') return
      clearInterval(timer)
      controller.abort(status === 'cancelled'
        ? new JobCancelledError(await job.getCancelReason())
        : new JobLeaseLostError(job.id))
    }).catch((err) => {
      logger.warn(`Heartbeat failed for job ${job.id}: ${toError(err).message}`)
    }).finally(() => {
      inFlight = false
    })
  }, Math.max(10, Math.floor(job.leaseDuration / 3)))
  return () => clearInterval(timer)
}
