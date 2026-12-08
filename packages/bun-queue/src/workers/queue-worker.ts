import type { Job } from '../job'
import type { QueueManager } from '../queue-manager'
import type { QueueDriverName, QueueManagerConfig } from '../types'
import { EventEmitter } from 'node:events'
import process from 'node:process'
import { scriptLoader } from '../commands'
import { FailedJobManager } from '../failed'
import { JobProcessor } from '../job-processor'
import { createLogger } from '../logger'
import { getQueueManager } from '../queue-manager'
import { backoffDelay, generateId, toError } from '../utils'

export interface WorkerOptions {
  connection?: string
  queue?: string | string[]
  name?: string
  delay?: number
  memory?: number // Memory limit in MB
  timeout?: number // Job timeout in ms
  sleep?: number // Sleep time when no jobs in ms
  maxTries?: number
  force?: boolean
  stopWhenEmpty?: boolean
  maxJobs?: number
  maxTime?: number // Max time in seconds
  rest?: number // Rest time between jobs in ms
}

export interface WorkerEvents {
  jobProcessing: (job: Job<any>) => void
  jobProcessed: (job: Job<any>, result: any) => void
  jobFailed: (job: Job<any>, error: Error) => void
  jobRetry: (job: Job<any>) => void
  workerStopping: (status: number) => void
  memoryExceeded: () => void
}

export interface WorkerStats {
  jobsProcessed: number
  jobsFailed: number
  startTime: Date
  uptime: number
  memoryUsage: number
  isRunning: boolean
}

/**
 * Laravel-style queue worker built on top of `bun-queue`'s atomic Lua job claiming,
 * `JobProcessor` class/handler hydration + middleware, real backoff retries,
 * and `FailedJobManager` logging.
 */
export class QueueWorker {
  private readonly manager: QueueManager
  private readonly failedJobManager: FailedJobManager
  private readonly processor: JobProcessor
  private readonly emitter = new EventEmitter()
  private readonly options: Required<Omit<WorkerOptions, 'queue'>> & { queues: string[] }
  private readonly logger = createLogger('queue-worker')

  private isRunning = false
  private shouldStop = false
  private workPromise: Promise<void> | null = null
  private jobsProcessed = 0
  private jobsFailed = 0
  private startTime = new Date()

  constructor(configOrManager?: QueueManagerConfig | QueueManager, options: WorkerOptions = {}) {
    if (configOrManager && 'connection' in configOrManager && typeof configOrManager.connection === 'function') {
      this.manager = configOrManager as QueueManager
    }
    else {
      this.manager = getQueueManager(configOrManager as QueueManagerConfig | undefined)
    }

    const failedDriver: QueueDriverName = (configOrManager && 'failed' in configOrManager && configOrManager.failed?.driver)
      ? configOrManager.failed.driver
      : (this.manager.connection(options.connection).config.driver || 'redis')

    this.failedJobManager = new FailedJobManager(failedDriver, {
      prefix: (configOrManager && 'failed' in configOrManager) ? configOrManager.failed?.prefix : undefined,
      table: (configOrManager && 'failed' in configOrManager) ? configOrManager.failed?.table : undefined,
      queueConfig: this.manager.connection(options.connection).config,
    })

    this.processor = new JobProcessor({
      logLevel: this.manager.connection(options.connection).config.logLevel,
    })

    const queues = Array.isArray(options.queue)
      ? options.queue
      : options.queue
        ? options.queue.split(',').map(q => q.trim()).filter(Boolean)
        : ['default']

    this.options = {
      connection: options.connection || this.manager.getDefaultConnection(),
      queues: queues.length > 0 ? queues : ['default'],
      name: options.name || `worker_${generateId()}`,
      delay: options.delay ?? 0,
      memory: options.memory ?? 128,
      timeout: options.timeout ?? 60000,
      sleep: options.sleep ?? 50,
      maxTries: options.maxTries ?? 3,
      force: options.force ?? false,
      stopWhenEmpty: options.stopWhenEmpty ?? false,
      maxJobs: options.maxJobs ?? 0,
      maxTime: options.maxTime ?? 0,
      rest: options.rest ?? 0,
    }
  }

  /**
   * Run the worker loop until stopped or limit reached.
   * Always resets `isRunning = false` in `finally` so `stop({ wait: true })` never deadlocks.
   */
  async work(): Promise<void> {
    if (this.isRunning) {
      throw new Error('Worker is already running')
    }

    this.isRunning = true
    this.shouldStop = false
    this.startTime = new Date()

    this.logger.info(`Starting worker "${this.options.name}" on ${this.options.connection} (${this.options.queues.join(', ')})`)

    const loop = (async () => {
      try {
        while (!this.shouldStop) {
          if (this.shouldStopDueToLimits()) {
            break
          }

          const processed = await this.runNextJob()

          if (!processed) {
            if (this.options.stopWhenEmpty) {
              this.logger.info('No jobs available, stopping worker (stopWhenEmpty)')
              break
            }
            await this.sleep(this.options.sleep)
          }
          else if (this.options.rest > 0) {
            await this.sleep(this.options.rest)
          }
        }
      }
      finally {
        this.isRunning = false
        this.workPromise = null
        this.emitter.emit('workerStopping', 0)
        this.logger.info(`Worker "${this.options.name}" stopped (processed=${this.jobsProcessed}, failed=${this.jobsFailed})`)
      }
    })()

    this.workPromise = loop
    return loop
  }

  /**
   * Gracefully stop the worker. Never deadlocks even with `{ wait: true }`.
   */
  async stop(status = 0, options: { wait?: boolean } = {}): Promise<void> {
    this.shouldStop = true
    if (options.wait && this.workPromise) {
      await this.workPromise.catch(() => {})
    }
    else if (!this.isRunning) {
      this.emitter.emit('workerStopping', status)
    }
  }

  /**
   * Restart the worker cleanly.
   */
  async restart(): Promise<void> {
    await this.stop(0, { wait: true })
    return this.work()
  }

  /**
   * Atomically claim and execute the next available job across configured queues.
   */
  private async runNextJob(): Promise<boolean> {
    const conn = this.manager.connection(this.options.connection)

    for (const queueName of this.options.queues) {
      const queue = conn.queue(queueName)
      await queue.ensureReady()

      // Promote due delayed jobs atomically
      await scriptLoader.execCommand(
        queue.redisClient,
        'promoteDelayed',
        [queue.getKey('delayed'), queue.getKey('waiting')],
        [Date.now().toString(), '100'],
      )

      const leaseToken = generateId()
      const claimedAt = Date.now()
      const claimed = await scriptLoader.execCommand(
        queue.redisClient,
        'claimJobs',
        [
          queue.getKey('waiting'),
          queue.getKey('active'),
          queue.getKey('meta:paused'),
          queue.getKey('active-leases'),
        ],
        ['1', claimedAt.toString(), leaseToken],
      ) as string[]

      if (!claimed || claimed.length === 0) continue

      const jobId = claimed[0]
      const job = await queue.getJob(jobId)
      if (!job) {
        await queue.redisClient.send('LREM', [queue.getKey('active'), '0', jobId]).catch(() => {})
        await queue.redisClient.send('HDEL', [queue.getKey('active-leases'), jobId]).catch(() => {})
        continue
      }

      job.leaseToken = leaseToken
      await queue.redisClient.send('HSET', [
        queue.getJobKey(jobId),
        'processedOn',
        claimedAt.toString(),
        'heartbeatAt',
        claimedAt.toString(),
        'leaseToken',
        leaseToken,
      ])
      job.processedOn = claimedAt
      job.heartbeatAt = claimedAt
      queue.events.emitJobActive(jobId)

      await this.processClaimedJob(job, leaseToken)
      return true
    }

    return false
  }

  private async processClaimedJob(queueJob: Job<any>, leaseToken: string): Promise<void> {
    this.emitter.emit('jobProcessing', queueJob)
    const timeout = queueJob.opts.timeout ?? this.options.timeout

    try {
      const result = await this.processor.processWithTimeout(queueJob, timeout)
      await queueJob.moveToCompleted(result, leaseToken)
      await queueJob.queue.onJobCompleted(queueJob)

      this.jobsProcessed += 1
      this.emitter.emit('jobProcessed', queueJob, result)
    }
    catch (rawError) {
      const error = toError(rawError)
      await this.handleJobException(queueJob, error, leaseToken)
    }
  }

  private async handleJobException(queueJob: Job<any>, error: Error, leaseToken: string): Promise<void> {
    const maxTries = queueJob.opts.attempts ?? this.options.maxTries
    const nextAttempt = queueJob.attemptsMade + 1

    if (nextAttempt < maxTries) {
      const configuredBackoff = queueJob.opts.backoff
      const delayMs = configuredBackoff
        ? backoffDelay(configuredBackoff, nextAttempt)
        : this.options.delay > 0
          ? this.options.delay
          : 0

      if (delayMs > 0) {
        await queueJob.moveToDelayedRetry(error, Date.now() + delayMs, leaseToken)
      }
      else {
        await queueJob.retryImmediately(error, leaseToken)
      }
      this.emitter.emit('jobRetry', queueJob)
      return
    }

    await queueJob.moveToFailed(error, undefined, leaseToken)
    await queueJob.queue.onJobFailed(queueJob)
    this.jobsFailed += 1

    let serializedPayload = '{}'
    try {
      serializedPayload = JSON.stringify(queueJob.data ?? {})
    }
    catch {
      serializedPayload = '{}'
    }

    await this.failedJobManager.log(
      this.options.connection,
      queueJob.queue.name,
      serializedPayload,
      error,
    )

    this.emitter.emit('jobFailed', queueJob, error)
  }

  private shouldStopDueToLimits(): boolean {
    if (this.options.maxJobs > 0 && this.jobsProcessed >= this.options.maxJobs) {
      this.logger.info(`Reached max jobs limit (${this.options.maxJobs})`)
      return true
    }

    if (this.options.maxTime > 0) {
      const elapsedSeconds = (Date.now() - this.startTime.getTime()) / 1000
      if (elapsedSeconds >= this.options.maxTime) {
        this.logger.info(`Reached max time limit (${this.options.maxTime}s)`)
        return true
      }
    }

    if (this.options.memory > 0) {
      const memoryUsageMB = process.memoryUsage().heapUsed / 1024 / 1024
      if (memoryUsageMB >= this.options.memory) {
        this.logger.warn(`Memory limit exceeded (${memoryUsageMB.toFixed(1)}MB >= ${this.options.memory}MB)`)
        this.emitter.emit('memoryExceeded')
        return true
      }
    }

    return false
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, Math.max(1, ms))
      if (typeof t.unref === 'function') t.unref()
    })
  }

  on<K extends keyof WorkerEvents>(event: K, listener: WorkerEvents[K]): this {
    this.emitter.on(event, listener)
    return this
  }

  off<K extends keyof WorkerEvents>(event: K, listener: WorkerEvents[K]): this {
    this.emitter.off(event, listener)
    return this
  }

  getStats(): WorkerStats {
    return {
      jobsProcessed: this.jobsProcessed,
      jobsFailed: this.jobsFailed,
      startTime: this.startTime,
      uptime: Math.floor((Date.now() - this.startTime.getTime()) / 1000),
      memoryUsage: Math.round((process.memoryUsage().heapUsed / 1024 / 1024) * 100) / 100,
      isRunning: this.isRunning,
    }
  }
}
