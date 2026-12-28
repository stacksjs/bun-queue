import type { Queue } from './queue'
import type { Job } from './job'
import { claimJobs, drainRunningJobs, executeJob, idleTime, untilAborted } from './job-execution'
import { createLogger } from './logger'
import { toError } from './utils'

export class Worker<T = any> {
  /** The queues that jobs are taken from, which can change at any time. */
  readonly queues: Set<Queue<T>>
  concurrency: number
  handler: (job: Job<T>, signal?: AbortSignal) => Promise<any>
  /** One entry per running handler; a job taken back and claimed again can briefly have two. */
  readonly processing: Set<Promise<void>> = new Set()
  running: boolean
  timer: ReturnType<typeof setTimeout> | null
  private microtaskQueued = false
  private microtaskBurst = 0
  private readonly controllers = new Set<AbortController>()
  private inFlightPoll: Promise<void> | null = null
  private idleDelayMs = 10
  private readonly minPollDelayMs = 10
  private readonly maxPollDelayMs = 100
  private wakePending = false
  /** Ends being woken for the jobs of a queue. */
  private readonly unlisten = new Map<Queue<T>, () => void>()
  private readonly logger = createLogger('worker')

  /** With several queues, they take turns, and `concurrency` is for all of them together. */
  constructor(
    queues: Queue<T> | Iterable<Queue<T>>,
    concurrency: number,
    handler: (job: Job<T>, signal?: AbortSignal) => Promise<any>,
  ) {
    if (!Number.isFinite(concurrency) || concurrency <= 0) {
      throw new Error('Concurrency must be greater than 0')
    }
    this.queues = new Set(Symbol.iterator in queues ? queues : [queues])
    this.concurrency = Math.floor(concurrency)
    this.handler = handler
    this.running = false
    this.timer = null
    const [first] = this.queues
    if (first) this.logger.setLevel(first.getLogLevel())
  }

  /**
   * Start processing jobs.
   */
  start(): void {
    if (this.running)
      return
    this.running = true
    for (const queue of this.queues) this.listen(queue)
    this.idleDelayMs = this.minPollDelayMs
    this.scheduleNextTick(0)
  }

  addQueue(queue: Queue<T>): void {
    this.queues.add(queue)
    if (this.running) this.listen(queue)
    this.wake()
  }

  private listen(queue: Queue<T>): void {
    if (!this.unlisten.has(queue)) this.unlisten.set(queue, queue.onWork(() => this.wake()))
  }

  /** Take no more jobs from `queue` once this resolves. Those that are running finish. */
  async removeQueue(queue: Queue<T>): Promise<void> {
    this.queues.delete(queue)
    this.unlisten.get(queue)?.()
    this.unlisten.delete(queue)
    // It may be claiming from the queue right now
    await this.inFlightPoll?.catch(() => {})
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
    for (const end of this.unlisten.values()) end()
    this.unlisten.clear()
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
    // Keeps the process alive: the local drivers have no open socket to do so
    this.timer = setTimeout(() => {
      this.timer = null
      void this.runTick()
    }, delayMs)
  }

  private async runTick(): Promise<void> {
    if (!this.running) return

    let claimedCount = 0
    let idleMs: number | null = null
    const pollPromise = (async () => {
      if (this.processing.size < this.concurrency) {
        claimedCount = await this.processJobs()
        if (claimedCount === 0 && this.running) idleMs = await idleTime(this.queues).catch(() => null)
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
        else if (idleMs !== null) {
          this.scheduleNextTick(idleMs)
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
  private async queueReady(queue: Queue<T>): Promise<boolean> {
    try {
      await queue.ensureReady()
      return true
    }
    catch (err) {
      if (queue.isClosed()) return false
      throw err
    }
  }

  /** Fill the free slots with jobs, asking each queue once. Returns how many jobs were started. */
  private async processJobs(): Promise<number> {
    let started = 0
    for (const queue of [...this.queues]) {
      if (!this.running || this.processing.size >= this.concurrency) break
      try {
        if (!await this.queueReady(queue) || !this.running || !this.queues.has(queue)) continue
        const { ids, leaseToken, claimedAt } = await claimJobs(queue, this.concurrency - this.processing.size)
        for (const jobId of ids) this.launch(queue, jobId, leaseToken, claimedAt)
        started += ids.length
        if (ids.length > 0 && this.queues.size > 1 && this.queues.delete(queue)) {
          // It had its turn
          this.queues.add(queue)
        }
      }
      catch (err) {
        this.logger.error(`Error processing jobs: ${toError(err).message}`)
      }
    }
    return started
  }

  private launch(queue: Queue<T>, jobId: string, leaseToken: string, claimedAt: number): void {
    const run = executeJob<T>(queue, jobId, {
      leaseToken,
      claimedAt,
      logger: this.logger,
      controllers: this.controllers,
      handler: (job, signal) => untilAborted(signal, (async () => this.handler(job, signal))()),
    }).then(() => {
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
