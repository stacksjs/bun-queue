import type { Job } from './job'
import type { Queue } from './queue'
import { scriptLoader } from './commands'
import { createLogger } from './logger'
import { backoffDelay, generateId, toError } from './utils'

export class JobTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Job timed out after ${timeoutMs}ms`)
    this.name = 'JobTimeoutError'
  }
}

export class LockContentionError extends Error {
  constructor(jobId: string) {
    super(`Failed to acquire lock for job ${jobId}`)
    this.name = 'LockContentionError'
  }
}

export class Worker<T = any> {
  queue: Queue<T>
  concurrency: number
  handler: (job: Job<T>) => Promise<any>
  processing: Map<string, Promise<any>>
  running: boolean
  timer: ReturnType<typeof setTimeout> | null
  private inFlightPoll: Promise<void> | null = null
  private idleDelayMs = 10
  private readonly minPollDelayMs = 10
  private readonly maxPollDelayMs = 50
  private readonly logger = createLogger('worker')

  constructor(
    queue: Queue<T>,
    concurrency: number,
    handler: (job: Job<T>) => Promise<any>,
  ) {
    if (!Number.isFinite(concurrency) || concurrency <= 0) {
      throw new Error('Concurrency must be greater than 0')
    }
    this.queue = queue
    this.concurrency = Math.floor(concurrency)
    this.handler = handler
    this.processing = new Map()
    this.running = false
    this.timer = null
    if ('getLogLevel' in queue && typeof queue.getLogLevel === 'function') {
      this.logger.setLevel(queue.getLogLevel())
    }
  }

  /**
   * Start processing jobs.
   */
  start(): void {
    if (this.running)
      return
    this.running = true
    this.idleDelayMs = this.minPollDelayMs
    this.scheduleNextTick(0)
  }

  /**
   * Stop processing jobs gracefully, awaiting in-flight polls and active jobs
   * without leaking shutdown timers.
   */
  async stop(timeout = 10000): Promise<void> {
    this.running = false

    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }

    if (this.inFlightPoll) {
      await this.inFlightPoll.catch(() => {})
    }

    if (this.processing.size > 0) {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null
      const timeoutPromise = new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(() => {
          this.logger.warn(`Worker shutdown timed out with ${this.processing.size} jobs still processing`)
          resolve()
        }, timeout)
        if (typeof timeoutHandle.unref === 'function') {
          timeoutHandle.unref()
        }
      })

      try {
        await Promise.race([
          Promise.allSettled(Array.from(this.processing.values())),
          timeoutPromise,
        ])
      }
      finally {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle)
        }
      }
    }
  }

  private scheduleNextTick(delayMs: number): void {
    if (!this.running) return
    if (this.timer) {
      clearTimeout(this.timer)
    }
    this.timer = setTimeout(() => {
      this.timer = null
      void this.runTick()
    }, delayMs)
    if (typeof this.timer.unref === 'function') {
      this.timer.unref()
    }
  }

  private async runTick(): Promise<void> {
    if (!this.running) return

    let claimedAny = false
    const pollPromise = (async () => {
      if (this.processing.size < this.concurrency) {
        claimedAny = await this.processJobs()
      }
    })()

    this.inFlightPoll = pollPromise
    try {
      await pollPromise
    }
    finally {
      if (this.inFlightPoll === pollPromise) {
        this.inFlightPoll = null
      }
      if (this.running) {
        this.idleDelayMs = claimedAny
          ? this.minPollDelayMs
          : Math.min(this.maxPollDelayMs, this.idleDelayMs + 10)
        this.scheduleNextTick(this.idleDelayMs)
      }
    }
  }

  /**
   * Promote due delayed jobs and atomically claim available waiting jobs.
   */
  private async processJobs(): Promise<boolean> {
    try {
      await this.moveDelayedJobsToWaiting()

      if (!this.running) return false

      const availableSlots = this.concurrency - this.processing.size
      if (availableSlots <= 0)
        return false

      const leaseToken = generateId()
      const now = Date.now()
      const claimed = await scriptLoader.execCommand(
        this.queue.redisClient,
        'claimJobs',
        [
          this.queue.getKey('waiting'),
          this.queue.getKey('active'),
          this.queue.getKey('meta:paused'),
          this.queue.getKey('active-leases'),
        ],
        [availableSlots.toString(), now.toString(), leaseToken],
      ) as string[]

      if (!claimed || claimed.length === 0)
        return false

      for (const jobId of claimed) {
        if (this.processing.has(jobId))
          continue
        this.queue.events?.emitJobActive(jobId)
        this.processJob(jobId, leaseToken, now)
      }

      return true
    }
    catch (err) {
      this.logger.error(`Error processing jobs: ${toError(err).message}`)
      return false
    }
  }

  /**
   * Process a single claimed job with lease fencing, heartbeats, timeout,
   * retry backoff, and dead-letter support.
   */
  private processJob(jobId: string, leaseToken: string, claimedAt: number): void {
    const promise = (async () => {
      let job: Job<T> | null = null
      try {
        const execute = async (loadedJob: Job<T>): Promise<any> => {
          loadedJob.leaseToken = leaseToken
          job = loadedJob

          const jobKey = this.queue.getJobKey(jobId)
          await this.queue.redisClient.send('HSET', [
            jobKey,
            'processedOn',
            claimedAt.toString(),
            'heartbeatAt',
            claimedAt.toString(),
            'leaseToken',
            leaseToken,
          ])
          loadedJob.processedOn = claimedAt
          loadedJob.heartbeatAt = claimedAt

          const result = await this.runWithHeartbeatAndTimeout(loadedJob)
          const completed = await loadedJob.moveToCompleted(result, leaseToken)

          if (completed && 'onJobCompleted' in this.queue && typeof this.queue.onJobCompleted === 'function') {
            await this.queue.onJobCompleted(loadedJob)
          }
          return result
        }

        if ('processJobWithLock' in this.queue && typeof this.queue.processJobWithLock === 'function') {
          const loaded = await this.queue.processJobWithLock(jobId, async (lockedJob) => {
            if (!lockedJob) return undefined
            return execute(lockedJob)
          })
          if (loaded === null) {
            // Orphan job ID whose hash was already removed — clean it from active
            await this.cleanupOrphanActive(jobId)
          }
        }
        else {
          const loadedJob = await this.queue.getJob(jobId)
          if (!loadedJob) {
            await this.cleanupOrphanActive(jobId)
            return
          }
          await execute(loadedJob)
        }
      }
      catch (rawErr) {
        const err = toError(rawErr)
        // Never fail another worker's job if we only hit lock contention
        if (err instanceof LockContentionError) {
          this.logger.warn(err.message)
          return
        }

        this.logger.error(`Error processing job ${jobId}: ${err.message}`)

        try {
          const currentJob = job ?? await this.queue.getJob(jobId)
          if (!currentJob) {
            await this.cleanupOrphanActive(jobId)
            return
          }
          currentJob.leaseToken = leaseToken

          const maxAttempts = currentJob.opts.attempts ?? 1
          const nextAttemptsMade = currentJob.attemptsMade + 1

          const useDeadLetter = currentJob.opts.deadLetter !== undefined
            ? (typeof currentJob.opts.deadLetter === 'object' && currentJob.opts.deadLetter !== null
                ? currentJob.opts.deadLetter.enabled !== false
                : Boolean(currentJob.opts.deadLetter))
            : Boolean(this.queue.getDefaultDeadLetterOptions()?.enabled)

          const deadLetterMaxRetries = (
            typeof currentJob.opts.deadLetter === 'object' && currentJob.opts.deadLetter !== null
              ? currentJob.opts.deadLetter.maxRetries
              : this.queue.getDefaultDeadLetterOptions()?.maxRetries
          ) ?? maxAttempts

          const shouldMoveToDlq = useDeadLetter && nextAttemptsMade >= deadLetterMaxRetries

          if (!shouldMoveToDlq && nextAttemptsMade < maxAttempts) {
            // Retryable failure: move directly to delayed or waiting WITHOUT touching `failed`
            const delay = backoffDelay(currentJob.opts.backoff, nextAttemptsMade)
            if (delay > 0) {
              await currentJob.moveToDelayedRetry(err, Date.now() + delay, leaseToken)
              this.queue.events?.emitJobDelayed(jobId, delay)
            }
            else {
              await currentJob.retryImmediately(err, leaseToken)
            }
            return
          }

          // Terminal failure
          await currentJob.moveToFailed(err, undefined, leaseToken)

          if ('onJobFailed' in this.queue && typeof this.queue.onJobFailed === 'function') {
            await this.queue.onJobFailed(currentJob)
          }

          if (shouldMoveToDlq) {
            await this.queue.moveToDeadLetter(currentJob.id, `Failed after ${currentJob.attemptsMade} attempts: ${err.message}`)
          }
        }
        catch (recoveryErr) {
          this.logger.error(`Error handling failure for job ${jobId}: ${toError(recoveryErr).message}`)
        }
      }
      finally {
        this.processing.delete(jobId)
      }
    })()

    this.processing.set(jobId, promise)
  }

  private async cleanupOrphanActive(jobId: string): Promise<void> {
    try {
      await this.queue.redisClient.send('LREM', [this.queue.getKey('active'), '0', jobId])
      await this.queue.redisClient.send('HDEL', [this.queue.getKey('active-leases'), jobId])
    }
    catch {
      // Ignore cleanup errors during shutdown
    }
  }

  /**
   * Run the handler while heartbeating the job and enforcing optional `opts.timeout`.
   */
  private async runWithHeartbeatAndTimeout(job: Job<T>): Promise<any> {
    const lease = Number(job.opts.lease) > 0 ? Number(job.opts.lease) : this.queue.stalledThreshold
    const beatInterval = Math.max(100, Math.floor(lease / 3))
    let beatTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
      job.heartbeat(job.leaseToken).then((alive) => {
        if (!alive && beatTimer) {
          clearInterval(beatTimer)
          beatTimer = null
        }
      }).catch((error) => {
        this.logger.warn(`Heartbeat for job ${job.id} failed: ${toError(error).message}`)
      })
    }, beatInterval)

    if (typeof beatTimer.unref === 'function') {
      beatTimer.unref()
    }

    const timeoutMs = Number(job.opts.timeout)
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null

    try {
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new JobTimeoutError(timeoutMs))
          }, timeoutMs)
          if (typeof timeoutHandle.unref === 'function') {
            timeoutHandle.unref()
          }
        })
        return await Promise.race([this.handler(job), timeoutPromise])
      }
      return await this.handler(job)
    }
    finally {
      if (beatTimer) {
        clearInterval(beatTimer)
        beatTimer = null
      }
      if (timeoutHandle) {
        clearTimeout(timeoutHandle)
        timeoutHandle = null
      }
    }
  }

  /**
   * Atomically promote due delayed jobs to waiting in bounded batches.
   */
  private async moveDelayedJobsToWaiting(): Promise<void> {
    const now = Date.now()
    await scriptLoader.execCommand(
      this.queue.redisClient,
      'promoteDelayed',
      [this.queue.getKey('delayed'), this.queue.getKey('waiting')],
      [now.toString(), '100'],
    )
  }

  /**
   * Adjust the concurrency level dynamically.
   */
  adjustConcurrency(newConcurrency: number): void {
    if (!Number.isFinite(newConcurrency) || newConcurrency <= 0) {
      throw new Error('Concurrency must be greater than 0')
    }
    this.concurrency = Math.floor(newConcurrency)
  }
}
