import type { Queue } from './queue'
import type { DeadLetterQueueOptions } from './types'
import { scriptLoader } from './commands'
import { Job } from './job'
import { JobManualFailError, JobManualReleaseError } from './job-base'
import { createLogger } from './logger'
import { backoffDelay, generateId, normalizeHash, toError } from './utils'

export class JobTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Job timed out after ${timeoutMs}ms`)
    this.name = 'JobTimeoutError'
  }
}

export class JobExpiredError extends Error {
  readonly isTerminal = true
  constructor(jobId: string) {
    super(`Job ${jobId} expired before execution (TTL exceeded)`)
    this.name = 'JobExpiredError'
  }
}

export class JobCancelledError extends Error {
  readonly isTerminal = true
  constructor(reason = 'Job cancelled') {
    super(reason)
    this.name = 'JobCancelledError'
  }
}

export class LockContentionError extends Error {
  constructor(jobId: string) {
    super(`Failed to acquire lock for job ${jobId}`)
    this.name = 'LockContentionError'
  }
}

export interface WorkerClaimGate {
  /** Try to synchronously reserve up to `max` execution permits before claiming from Redis. */
  tryReserve: (max: number) => number
  /** Release `count` previously reserved permits (default 1). */
  release: (count?: number) => void
}

export class Worker<T = any> {
  queue: Queue<T>
  concurrency: number
  handler: (job: Job<T>, signal?: AbortSignal) => Promise<any>
  processing: Map<string, Promise<any>>
  running: boolean
  timer: ReturnType<typeof setTimeout> | null
  private microtaskQueued = false
  private microtaskBurst = 0
  private readonly activeControllers = new Map<string, AbortController>()
  private readonly claimGate?: WorkerClaimGate
  private inFlightPoll: Promise<void> | null = null
  private idleDelayMs = 10
  private readonly minPollDelayMs = 10
  private readonly maxPollDelayMs = 100
  private wakePending = false
  private readonly logger = createLogger('worker')

  constructor(
    queue: Queue<T>,
    concurrency: number,
    handler: (job: Job<T>, signal?: AbortSignal) => Promise<any>,
    options?: { claimGate?: WorkerClaimGate },
  ) {
    if (!Number.isFinite(concurrency) || concurrency <= 0) {
      throw new Error('Concurrency must be greater than 0')
    }
    this.queue = queue
    this.concurrency = Math.floor(concurrency)
    this.handler = handler
    this.claimGate = options?.claimGate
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
   * Immediately wake the worker to claim newly available work without waiting
   * for the idle polling timer.
   */
  wake(): void {
    if (!this.running) return
    this.idleDelayMs = this.minPollDelayMs
    if (this.inFlightPoll) {
      this.wakePending = true
      return
    }
    this.scheduleNextTick(0)
  }

  /**
   * Stop processing jobs gracefully, awaiting in-flight polls and active jobs
   * without leaking shutdown timers. Aborts remaining jobs if timeout expires.
   */
  async stop(timeout = 10000): Promise<void> {
    this.running = false
    this.wakePending = false
    this.microtaskQueued = false
    this.microtaskBurst = 0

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
          for (const controller of this.activeControllers.values()) {
            controller.abort(new Error('Worker shutdown timeout'))
          }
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
      this.timer = null
    }
    if (delayMs <= 0 && this.microtaskBurst < 64) {
      if (this.microtaskQueued) return
      this.microtaskQueued = true
      this.microtaskBurst++
      queueMicrotask(() => {
        this.microtaskQueued = false
        if (this.running) {
          void this.runTick()
        }
      })
      return
    }
    this.microtaskBurst = 0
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

    let claimedCount = 0
    const pollPromise = (async () => {
      if (this.processing.size < this.concurrency) {
        claimedCount = await this.processJobs()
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
        const woke = this.wakePending
        this.wakePending = false
        if (this.processing.size >= this.concurrency) {
          // Saturated: processJob() finally will call wake() as soon as a slot opens
          this.idleDelayMs = this.minPollDelayMs
        }
        else if (woke || claimedCount > 0) {
          this.idleDelayMs = this.minPollDelayMs
          this.scheduleNextTick(0)
        }
        else {
          const nextDelay = this.idleDelayMs
          this.idleDelayMs = Math.min(this.maxPollDelayMs, Math.max(this.minPollDelayMs, this.idleDelayMs * 2))
          this.scheduleNextTick(nextDelay)
        }
      }
    }
  }

  /**
   * Wait for the queue's startup before claiming from it, as that is what makes
   * a pause left by an older bun-queue count. False once the queue is closed.
   */
  private async queueReady(): Promise<boolean> {
    try {
      await this.queue.ensureReady()
      return true
    }
    catch (err) {
      if (this.queue.isClosed()) return false
      throw err
    }
  }

  /**
   * Atomically promote due delayed jobs AND claim available prioritized/waiting jobs in 1 RTT.
   */
  private async processJobs(): Promise<number> {
    let reserved = 0
    try {
      if (!this.running || !(await this.queueReady()) || !this.running) return 0

      const availableSlots = this.concurrency - this.processing.size
      if (availableSlots <= 0)
        return 0

      const claimLimit = this.claimGate ? this.claimGate.tryReserve(availableSlots) : availableSlots
      if (claimLimit <= 0)
        return 0
      reserved = this.claimGate ? claimLimit : 0

      const leaseToken = generateId()
      const now = Date.now()
      const claimed = await scriptLoader.execCommand(
        this.queue.redisClient,
        'promoteAndClaim',
        [
          this.queue.getKey('delayed'),
          this.queue.getKey('waiting'),
          this.queue.getKey('active'),
          this.queue.getKey('meta:paused'),
          this.queue.getKey('active-leases'),
          this.queue.getKey('prioritized'),
          this.queue.getKey('delayed-priorities'),
        ],
        [claimLimit.toString(), now.toString(), leaseToken, '100'],
      ) as string[]

      if (!claimed || claimed.length === 0) {
        if (reserved > 0) {
          this.claimGate?.release(reserved)
          reserved = 0
        }
        return 0
      }

      if (reserved > claimed.length) {
        this.claimGate?.release(reserved - claimed.length)
      }
      reserved = 0

      let started = 0
      for (const jobId of claimed) {
        if (this.processing.has(jobId)) {
          // Rare same-worker reclaim while previous timed-out execution is still unwinding:
          // do NOT strand the job; abort the stale controller and wait for cleanup or requeue.
          const prevController = this.activeControllers.get(jobId)
          prevController?.abort(new Error('Job reclaimed'))
        }
        this.queue.events?.emitJobActive(jobId)
        this.processJob(jobId, leaseToken, now, Boolean(this.claimGate))
        started += 1
      }

      return started
    }
    catch (err) {
      if (reserved > 0) {
        this.claimGate?.release(reserved)
      }
      this.logger.error(`Error processing jobs: ${toError(err).message}`)
      return 0
    }
  }

  /**
   * Process a single claimed job with lease fencing, heartbeats, AbortSignal,
   * timeout, retry backoff, and dead-letter support.
   */
  private processJob(jobId: string, leaseToken: string, claimedAt: number, holdsGatePermit = false): void {
    let promise!: Promise<void>
    promise = (async () => {
      let job: Job<T> | null = null
      try {
        const jobKey = this.queue.getJobKey(jobId)
        const raw = await scriptLoader.execCommand(
          this.queue.redisClient,
          'startJob',
          [jobKey, this.queue.getKey('active'), this.queue.getKey('active-leases')],
          [jobId, leaseToken, claimedAt.toString()],
        )

        if (raw === null || raw === undefined) {
          // Job was deleted before execution; startJob already cleaned active & active-leases atomically
          return
        }
        if (raw === 'LEASE_LOST') {
          this.logger.warn(`Lease lost before starting job ${jobId}; aborting stale execution`)
          return
        }
        if (raw === 'EXPIRED' || raw === 'CANCELLED') {
          const terminalErr = raw === 'EXPIRED'
            ? new JobExpiredError(jobId)
            : new JobCancelledError('Job cancelled before start')
          const currentJob = await this.queue.getJob(jobId)
          if (!currentJob) {
            await this.cleanupOrphanActive(jobId)
            return
          }
          currentJob.leaseToken = leaseToken
          const failed = await currentJob.moveToFailed(terminalErr, undefined, leaseToken)
          if (failed && 'onJobFailed' in this.queue && typeof this.queue.onJobFailed === 'function') {
            await this.queue.onJobFailed(currentJob)
          }
          return
        }

        const jobObj = normalizeHash(raw)
        const loadedJob = new Job<T>(this.queue, jobId)
        if (!jobObj || !loadedJob.hydrateFromHash(jobObj)) {
          await this.cleanupOrphanActive(jobId)
          return
        }

        loadedJob.leaseToken = leaseToken
        loadedJob.processedOn = claimedAt
        loadedJob.heartbeatAt = claimedAt
        job = loadedJob

        const hooks = typeof this.queue.getHooks === 'function' ? this.queue.getHooks() : undefined
        const trace = (loadedJob.traceparent || loadedJob.tracestate)
          ? { traceparent: loadedJob.traceparent, tracestate: loadedJob.tracestate }
          : undefined

        if (hooks?.onBeforeProcess) {
          try {
            await hooks.onBeforeProcess({ job: loadedJob, queue: this.queue.name, trace })
          }
          catch (hookErr) {
            this.logger.warn(`onBeforeProcess hook error for job ${jobId}: ${toError(hookErr).message}`)
          }
        }

        await this.queue.onJobStarted(loadedJob)

        const startedAt = Date.now()
        let result: any
        try {
          result = await this.runWithHeartbeatAndTimeout(loadedJob)
        }
        catch (handlerErr) {
          if (hooks?.onError) {
            try {
              await hooks.onError({
                job: loadedJob,
                queue: this.queue.name,
                error: toError(handlerErr),
                durationMs: Date.now() - startedAt,
                trace,
              })
            }
            catch (hookErr) {
              this.logger.warn(`onError hook error for job ${jobId}: ${toError(hookErr).message}`)
            }
          }
          throw handlerErr
        }

        const completed = await loadedJob.moveToCompleted(result, leaseToken)

        if (completed) {
          if (hooks?.onAfterProcess) {
            try {
              await hooks.onAfterProcess({
                job: loadedJob,
                queue: this.queue.name,
                result,
                durationMs: Date.now() - startedAt,
                trace,
              })
            }
            catch (hookErr) {
              this.logger.warn(`onAfterProcess hook error for job ${jobId}: ${toError(hookErr).message}`)
            }
          }
          if ('onJobCompleted' in this.queue && typeof this.queue.onJobCompleted === 'function') {
            await this.queue.onJobCompleted(loadedJob)
          }
        }
      }
      catch (rawErr) {
        const err = toError(rawErr)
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

          // Middleware-requested release without burning an attempt (OverlappingJobError / RateLimitExceededError)
          const releaseAfterSeconds = (err as any)?.releaseAfterSeconds
          if (typeof releaseAfterSeconds === 'number' && Number.isFinite(releaseAfterSeconds) && releaseAfterSeconds >= 0) {
            const delayMs = Math.max(0, Math.floor(releaseAfterSeconds * 1000))
            if (delayMs > 0) {
              const moved = await currentJob.moveToDelayedRetry(err, Date.now() + delayMs, leaseToken, true)
              if (moved) this.queue.events?.emitJobDelayed(jobId, delayMs)
            }
            else {
              await currentJob.retryImmediately(err, leaseToken, true)
            }
            return
          }

          const maxAttempts = currentJob.opts.attempts ?? 1
          const nextAttemptsMade = currentJob.attemptsMade + 1
          const forceTerminal = (err instanceof JobManualFailError) || Boolean((err as any)?.isTerminal)

          if (err instanceof JobManualReleaseError && nextAttemptsMade < maxAttempts) {
            if (err.releaseDelayMs > 0) {
              const delayed = await currentJob.moveToDelayedRetry(err, Date.now() + err.releaseDelayMs, leaseToken)
              if (delayed) {
                this.queue.events?.emitJobDelayed(jobId, err.releaseDelayMs)
                this.queue.events?.emitJobRetried(jobId, currentJob.attemptsMade)
              }
            }
            else {
              const requeued = await currentJob.retryImmediately(err, leaseToken)
              if (requeued) {
                this.queue.events?.emitJobRetried(jobId, currentJob.attemptsMade)
              }
            }
            return
          }

          const perJobDlq = typeof currentJob.opts.deadLetter === 'object' && currentJob.opts.deadLetter !== null
            ? currentJob.opts.deadLetter as DeadLetterQueueOptions
            : undefined

          const useDeadLetter = currentJob.opts.deadLetter !== undefined
            ? (perJobDlq ? perJobDlq.enabled !== false : Boolean(currentJob.opts.deadLetter))
            : Boolean(this.queue.getDefaultDeadLetterOptions()?.enabled)

          const deadLetterMaxRetries = (
            perJobDlq?.maxRetries ?? this.queue.getDefaultDeadLetterOptions()?.maxRetries
          ) ?? maxAttempts

          const shouldMoveToDlq = useDeadLetter && (forceTerminal || nextAttemptsMade >= deadLetterMaxRetries)

          if (!forceTerminal && !shouldMoveToDlq && nextAttemptsMade < maxAttempts) {
            // Retryable failure: move directly to delayed or waiting WITHOUT touching `failed`
            const delay = backoffDelay(currentJob.opts.backoff, nextAttemptsMade)
            if (delay > 0) {
              const delayed = await currentJob.moveToDelayedRetry(err, Date.now() + delay, leaseToken)
              if (delayed) {
                this.queue.events?.emitJobDelayed(jobId, delay)
                this.queue.events?.emitJobRetried(jobId, currentJob.attemptsMade)
              }
            }
            else {
              const requeued = await currentJob.retryImmediately(err, leaseToken)
              if (requeued) {
                this.queue.events?.emitJobRetried(jobId, currentJob.attemptsMade)
              }
            }
            return
          }

          // Terminal failure: verify lease ownership via moveToFailed return value
          const failed = await currentJob.moveToFailed(err, undefined, leaseToken)
          if (!failed) {
            this.logger.warn(`Skipped terminal failure transition for job ${jobId} (lease lost or job removed)`)
            return
          }

          if ('onJobFailed' in this.queue && typeof this.queue.onJobFailed === 'function') {
            await this.queue.onJobFailed(currentJob)
          }

          if (shouldMoveToDlq) {
            // Pass the in-memory `currentJob` so DLQ still succeeds even when `removeOnFail: true` deleted the hash
            await this.queue.moveJobToDeadLetter(
              currentJob,
              `Failed after ${currentJob.attemptsMade} attempts: ${err.message}`,
              perJobDlq,
            )
          }
        }
        catch (recoveryErr) {
          this.logger.error(`Error handling failure for job ${jobId}: ${toError(recoveryErr).message}`)
        }
      }
      finally {
        if (holdsGatePermit) {
          this.claimGate?.release(1)
        }
        if (this.processing.get(jobId) === promise) {
          this.processing.delete(jobId)
        }
        if (this.running && this.processing.size < this.concurrency) {
          this.wake()
        }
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
   * Run the handler while heartbeating the job, wiring cooperative AbortSignal
   * cancellation, and enforcing optional `opts.timeout`.
   */
  private async runWithHeartbeatAndTimeout(job: Job<T>): Promise<any> {
    const abortController = new AbortController()
    job.signal = abortController.signal
    this.activeControllers.set(job.id, abortController)

    const lease = Number(job.opts.lease) > 0 ? Number(job.opts.lease) : this.queue.stalledThreshold
    // Clamp beatInterval below lease/2 so short leases (e.g. 50-150ms) still heartbeat in time
    const beatInterval = Math.max(10, Math.min(Math.max(10, Math.floor(lease / 2)), Math.floor(lease / 3) || 10))
    let beatInFlight = false
    let rejectAbort: ((_err: Error) => void) | null = null
    const abortRacePromise = new Promise<never>((_, reject) => {
      rejectAbort = reject
    })
    // Prevent unhandled rejection if handler completes before lease loss / cancellation
    abortRacePromise.catch(() => {})

    const onExternalAbort = (): void => {
      const reason = abortController.signal.reason
      rejectAbort?.(reason instanceof Error ? reason : new JobCancelledError(typeof reason === 'string' ? reason : 'Job cancelled'))
    }
    abortController.signal.addEventListener('abort', onExternalAbort, { once: true })

    let beatTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
      if (beatInFlight) return
      beatInFlight = true
      job.heartbeatStatus(job.leaseToken).then((status) => {
        if (status !== 'alive') {
          if (beatTimer) {
            clearInterval(beatTimer)
            beatTimer = null
          }
          const abortErr = status === 'cancelled'
            ? new JobCancelledError('Job cancelled')
            : new LockContentionError(job.id)
          abortController.abort(abortErr)
          rejectAbort?.(abortErr)
        }
      }).catch((error) => {
        this.logger.warn(`Heartbeat for job ${job.id} failed: ${toError(error).message}`)
      }).finally(() => {
        beatInFlight = false
      })
    }, beatInterval)

    if (typeof beatTimer.unref === 'function') {
      beatTimer.unref()
    }

    const timeoutMs = Number(job.opts.timeout)
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null

    try {
      const racers: Array<Promise<any>> = [this.handler(job, abortController.signal), abortRacePromise]
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            const timeoutErr = new JobTimeoutError(timeoutMs)
            abortController.abort(timeoutErr)
            reject(timeoutErr)
          }, timeoutMs)
          if (typeof timeoutHandle.unref === 'function') {
            timeoutHandle.unref()
          }
        })
        racers.push(timeoutPromise)
      }
      return await Promise.race(racers)
    }
    finally {
      abortController.signal.removeEventListener('abort', onExternalAbort)
      // Identity-guarded deletion prevents attempt #1 from deleting attempt #2's AbortController
      if (this.activeControllers.get(job.id) === abortController) {
        this.activeControllers.delete(job.id)
      }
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
   * Abort an active job currently executing on this local worker instance.
   */
  cancelLocalJob(jobId: string, reason = 'Job cancelled'): boolean {
    const controller = this.activeControllers.get(jobId)
    if (!controller) return false
    if (!controller.signal.aborted) {
      controller.abort(new JobCancelledError(reason))
    }
    return true
  }

  /**
   * Adjust the concurrency level dynamically.
   */
  adjustConcurrency(newConcurrency: number): void {
    if (!Number.isFinite(newConcurrency) || newConcurrency <= 0) {
      throw new Error('Concurrency must be greater than 0')
    }
    this.concurrency = Math.floor(newConcurrency)
    if (this.running && this.processing.size < this.concurrency) {
      this.wake()
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop()
  }
}
