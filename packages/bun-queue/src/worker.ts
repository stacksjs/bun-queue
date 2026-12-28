import type { Queue } from './queue'
import type { Job } from './job'
import { claimJobs, drainRunningJobs, executeJob, untilAborted } from './job-execution'
import { createLogger } from './logger'
import { toError } from './utils'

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
  /** One entry per running handler; a job taken back and claimed again can briefly have two. */
  readonly processing: Set<Promise<void>> = new Set()
  running: boolean
  timer: ReturnType<typeof setTimeout> | null
  private microtaskQueued = false
  private microtaskBurst = 0
  private readonly controllers = new Set<AbortController>()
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
   * Jobs still running after `timeout` ms are aborted and put back in the queue
   * without using up an attempt.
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

    await drainRunningJobs(this.processing, this.controllers, timeout, this.logger)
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

      const { ids, leaseToken, claimedAt } = await claimJobs(this.queue, claimLimit)
      if (reserved > ids.length) {
        this.claimGate?.release(reserved - ids.length)
      }
      reserved = 0

      for (const jobId of ids) {
        this.launch(jobId, leaseToken, claimedAt)
      }
      return ids.length
    }
    catch (err) {
      if (reserved > 0) {
        this.claimGate?.release(reserved)
      }
      this.logger.error(`Error processing jobs: ${toError(err).message}`)
      return 0
    }
  }

  private launch(jobId: string, leaseToken: string, claimedAt: number): void {
    const run = executeJob<T>(this.queue, jobId, {
      leaseToken,
      claimedAt,
      logger: this.logger,
      controllers: this.controllers,
      handler: (job, signal) => untilAborted(signal, (async () => this.handler(job, signal))()),
    }).then(() => {
      this.claimGate?.release(1)
      this.processing.delete(run)
      if (this.running && this.processing.size < this.concurrency) {
        this.wake()
      }
    })
    this.processing.add(run)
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
