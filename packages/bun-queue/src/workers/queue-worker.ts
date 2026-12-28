import type { Job } from '../job'
import type { JobMiddleware } from '../job-base'
import type { Queue } from '../queue'
import type { QueueManager } from '../queue-manager'
import type { LogLevel, QueueDriverName, QueueManagerConfig } from '../types'
import { EventEmitter } from 'node:events'
import process from 'node:process'
import { emitSafely } from '../events'
import { FailedJobManager } from '../failed'
import { claimJobs, drainRunningJobs, executeJob, idleTime } from '../job-execution'
import { JobProcessor } from '../job-processor'
import { createLogger } from '../logger'
import { createWorkerManager, getQueueManager } from '../queue-manager'
import { generateId, toError } from '../utils'

export type QueueSchedulingStrategy = 'priority' | 'round-robin' | 'weighted'

export interface WorkerOptions {
  connection?: string
  queue?: string | string[]
  name?: string
  concurrency?: number
  queueStrategy?: QueueSchedulingStrategy
  /** Time in ms between the attempts of a job that has no backoff of its own. */
  delay?: number
  memory?: number // Stop after a job once the process uses this many MB (default: 0 = unlimited)
  timeout?: number // Job timeout in ms
  sleep?: number // Time between two looks for jobs in ms when there are none, where Redis can't tell about new ones
  /** Attempts for a job that sets none (default: 3). */
  maxTries?: number
  force?: boolean
  stopWhenEmpty?: boolean
  maxJobs?: number
  maxTime?: number // Max time in seconds
  rest?: number // Rest time between jobs in ms
  middleware?: JobMiddleware[]
  logLevel?: LogLevel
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
  activeJobs: number
  paused: boolean
  startTime: Date
  uptime: number
  memoryUsage: number
  isRunning: boolean
}

interface WeightedQueueEntry {
  name: string
  weight: number
}

function parseWeightedQueues(input: string | string[] | undefined): WeightedQueueEntry[] {
  const rawList = Array.isArray(input)
    ? input
    : input
      ? input.split(',').map(q => q.trim()).filter(Boolean)
      : ['default']

  const entries: WeightedQueueEntry[] = []
  for (const raw of rawList) {
    const colonIdx = raw.lastIndexOf(':')
    if (colonIdx > 0) {
      const weight = Number.parseInt(raw.slice(colonIdx + 1), 10)
      if (Number.isFinite(weight) && weight > 0) {
        entries.push({ name: raw.slice(0, colonIdx), weight })
        continue
      }
    }
    entries.push({ name: raw, weight: 1 })
  }
  return entries.length > 0 ? entries : [{ name: 'default', weight: 1 }]
}

/**
 * Laravel-style queue worker built on top of `bun-queue`'s atomic `promoteAndClaim`
 * Lua script, active job heartbeating, `AbortSignal` cancellation, concurrency > 1,
 * weighted/round-robin multi-queue scheduling, `JobProcessor`, and `FailedJobManager`.
 */
export class QueueWorker {
  private readonly manager: QueueManager
  /** Whether the manager was created for this worker, which then closes it. */
  private readonly ownsManager: boolean
  private readonly failedJobManager: FailedJobManager
  private readonly processor: JobProcessor
  private readonly emitter = new EventEmitter()
  private readonly weightedQueues: WeightedQueueEntry[]
  private readonly expandedWeightedOrder: string[]
  private readonly options: Required<Omit<WorkerOptions, 'queue' | 'middleware' | 'logLevel' | 'delay' | 'maxTries'>> & Pick<WorkerOptions, 'delay' | 'maxTries'> & {
    queues: string[]
    middleware: JobMiddleware[]
    logLevel?: LogLevel
  }
  private readonly logger = createLogger('queue-worker')

  private isRunning = false
  private paused = false
  private shouldStop = false
  private stopStatus = 0
  private workPromise: Promise<void> | null = null
  private sleepCancel: (() => void) | null = null
  /** Whether there may be new jobs since the last look for them. */
  private workPending = false
  private readonly activeTasks = new Set<Promise<void>>()
  private readonly activeControllers = new Set<AbortController>()
  private queueCursor = 0
  private jobsProcessed = 0
  private jobsFailed = 0
  private jobsDispatched = 0
  private startTime = new Date()

  constructor(configOrManager?: QueueManagerConfig | QueueManager, options: WorkerOptions = {}) {
    if (configOrManager && 'connection' in configOrManager && typeof configOrManager.connection === 'function') {
      this.manager = configOrManager as QueueManager
      this.ownsManager = false
    }
    else {
      this.manager = configOrManager ? createWorkerManager(configOrManager as QueueManagerConfig) : getQueueManager()
      this.ownsManager = Boolean(configOrManager)
    }

    const managerCfg = this.manager.getConfig()
    const connConfig = this.manager.connection(options.connection).config
    const failedCfg = managerCfg.failed
    const failedDriver: QueueDriverName = failedCfg?.driver || connConfig.driver || 'redis'

    this.failedJobManager = new FailedJobManager(failedDriver, {
      prefix: failedCfg?.prefix,
      table: failedCfg?.table,
      path: failedCfg?.path,
      url: failedCfg?.url,
      maxAge: failedCfg?.maxAge,
      maxCount: failedCfg?.maxCount,
      queueConfig: connConfig,
      queueManager: this.manager,
    })

    this.processor = new JobProcessor({
      logLevel: connConfig.logLevel,
    })

    this.weightedQueues = parseWeightedQueues(options.queue)
    this.expandedWeightedOrder = []
    for (const entry of this.weightedQueues) {
      for (let i = 0; i < Math.min(entry.weight, 20); i++) {
        this.expandedWeightedOrder.push(entry.name)
      }
    }

    this.options = {
      connection: options.connection || this.manager.getDefaultConnection(),
      queues: this.weightedQueues.map(e => e.name),
      name: options.name || `worker_${generateId()}`,
      concurrency: Math.max(1, Math.floor(options.concurrency ?? 1)),
      queueStrategy: options.queueStrategy ?? (this.weightedQueues.some(q => q.weight > 1) ? 'weighted' : 'priority'),
      delay: options.delay,
      memory: options.memory ?? 0,
      timeout: options.timeout ?? 60000,
      sleep: options.sleep ?? 50,
      maxTries: options.maxTries,
      force: options.force ?? false,
      stopWhenEmpty: options.stopWhenEmpty ?? false,
      maxJobs: options.maxJobs ?? 0,
      maxTime: options.maxTime ?? 0,
      rest: options.rest ?? 0,
      middleware: options.middleware ? [...options.middleware] : [],
      logLevel: options.logLevel ?? connConfig.logLevel,
    }
    if (this.options.logLevel) {
      this.logger.setLevel(this.options.logLevel)
    }
  }

  getExitCode(): number {
    return this.stopStatus
  }

  pause(): void {
    this.paused = true
  }

  resume(): void {
    this.paused = false
    this.sleepCancel?.()
  }

  /** Close the connections that belong to this worker. */
  async close(): Promise<void> {
    this.failedJobManager.close()
    if (this.ownsManager) await this.manager.close()
  }

  /**
   * Run the worker loop until stopped or limit reached.
   * Always awaits in-flight jobs and resets `isRunning = false` in `finally`.
   */
  async work(): Promise<void> {
    if (this.isRunning) {
      throw new Error('Worker is already running')
    }

    this.isRunning = true
    this.shouldStop = false
    this.stopStatus = 0
    this.jobsProcessed = 0
    this.jobsFailed = 0
    this.jobsDispatched = 0
    this.startTime = new Date()

    this.logger.info(`Starting worker "${this.options.name}" on ${this.options.connection} (${this.options.queues.join(', ')})`)

    const listening = this.getQueues().map(queue => queue.onWork(() => {
      this.workPending = true
      this.sleepCancel?.()
    }))

    const loop = (async () => {
      try {
        while (!this.shouldStop) {
          if (this.shouldStopDueToLimits()) {
            break
          }

          if (this.paused) {
            await this.sleep(this.options.sleep)
            continue
          }

          if (this.activeTasks.size >= this.options.concurrency) {
            await Promise.race(this.activeTasks)
            continue
          }

          let claimed = 0
          this.workPending = false
          try {
            claimed = await this.claimAndLaunchJobs()
          }
          catch (err) {
            this.logger.error(`Worker "${this.options.name}" poll error: ${toError(err).message}`)
            await this.sleep(Math.max(this.options.sleep, 200))
            continue
          }

          if (claimed === 0) {
            if (this.activeTasks.size > 0) {
              await Promise.race([
                Promise.race(this.activeTasks),
                this.waitForWork(),
              ])
              continue
            }
            if (this.options.stopWhenEmpty) {
              this.logger.info('No jobs available, stopping worker (stopWhenEmpty)')
              break
            }
            await this.waitForWork()
          }
          else if (this.options.concurrency === 1 && this.activeTasks.size > 0) {
            await Promise.allSettled(this.activeTasks)
            if (this.options.rest > 0 && !this.shouldStop) {
              await this.sleep(this.options.rest)
            }
          }
          else if (this.options.rest > 0 && !this.shouldStop) {
            await this.sleep(this.options.rest)
          }
        }

        if (this.activeTasks.size > 0) {
          await Promise.allSettled(this.activeTasks)
        }
      }
      finally {
        for (const end of listening) end()
        this.isRunning = false
        this.workPromise = null
        this.emit('workerStopping', this.stopStatus)
        this.logger.info(`Worker "${this.options.name}" stopped (processed=${this.jobsProcessed}, failed=${this.jobsFailed})`)
      }
    })()

    this.workPromise = loop
    return loop
  }

  /**
   * Gracefully stop the worker (waking any idle sleep immediately) and optionally wait for draining.
   */
  async stop(status = 0, options: { wait?: boolean, close?: boolean, timeout?: number } = {}): Promise<void> {
    this.shouldStop = true
    this.stopStatus = status
    this.sleepCancel?.()

    if (options.wait && this.workPromise) {
      if (options.timeout !== undefined) {
        await drainRunningJobs([this.workPromise], this.activeControllers, options.timeout, this.logger)
      }
      else {
        await this.workPromise.catch(() => {})
      }
    }
    else if (!this.isRunning) {
      this.emit('workerStopping', status)
    }

    if (options.close) {
      await this.close()
    }
  }

  async restart(): Promise<void> {
    await this.stop(0, { wait: true })
    return this.work()
  }

  private getOrderedQueuesForTick(): string[] {
    if (this.options.queues.length <= 1 || this.options.queueStrategy === 'priority') {
      return this.options.queues
    }

    if (this.options.queueStrategy === 'round-robin') {
      const start = this.queueCursor % this.options.queues.length
      this.queueCursor = (this.queueCursor + 1) % this.options.queues.length
      return [
        ...this.options.queues.slice(start),
        ...this.options.queues.slice(0, start),
      ]
    }

    // weighted: start from current weighted slot, deduplicating remaining queues
    const primary = this.expandedWeightedOrder[this.queueCursor % this.expandedWeightedOrder.length]
    this.queueCursor = (this.queueCursor + 1) % this.expandedWeightedOrder.length
    const seen = new Set<string>([primary])
    const out = [primary]
    for (const q of this.options.queues) {
      if (!seen.has(q)) {
        seen.add(q)
        out.push(q)
      }
    }
    return out
  }

  private async claimAndLaunchJobs(): Promise<number> {
    const conn = this.manager.connection(this.options.connection)
    const orderedQueues = this.getOrderedQueuesForTick()
    let totalLaunched = 0

    for (const queueName of orderedQueues) {
      let available = this.options.concurrency - this.activeTasks.size
      if (this.options.maxJobs > 0) {
        const remainingBudget = Math.max(0, this.options.maxJobs - this.jobsDispatched)
        available = Math.min(available, remainingBudget)
      }
      if (available <= 0 || this.shouldStop) break

      const queue = conn.queue(queueName)
      await queue.ensureReady()
      queue.startCleanup()

      const { ids, leaseToken, claimedAt } = await claimJobs(queue, available)
      for (const jobId of ids) {
        this.jobsDispatched += 1
        const task = this.runClaimedJob(queue, jobId, leaseToken, claimedAt).finally(() => {
          this.activeTasks.delete(task)
        })
        this.activeTasks.add(task)
      }
      totalLaunched += ids.length
    }

    return totalLaunched
  }

  private async runClaimedJob(queue: Queue<any>, jobId: string, leaseToken: string, claimedAt: number): Promise<void> {
    const outcome = await executeJob(queue, jobId, {
      leaseToken,
      claimedAt,
      logger: this.logger,
      controllers: this.activeControllers,
      defaultAttempts: this.options.maxTries,
      defaultTimeout: this.options.timeout,
      defaultRetryDelay: this.options.delay,
      onStart: job => this.emit('jobProcessing', job),
      handler: job => this.processor.process(job, {
        maxTries: this.options.maxTries,
        workerMiddleware: this.options.middleware,
      }),
    })

    if (outcome.status === 'completed') {
      this.jobsProcessed += 1
      this.emit('jobProcessed', outcome.job, outcome.result)
    }
    else if (outcome.status === 'retrying') {
      this.emit('jobRetry', outcome.job)
    }
    else if (outcome.status === 'failed') {
      this.jobsFailed += 1
      await this.recordFailure(outcome.job, outcome.error)
      this.emit('jobFailed', outcome.job, outcome.error)
    }
    else {
      // Nothing ran to the end, so it does not count towards `maxJobs`
      this.jobsDispatched -= 1
    }
  }

  private async recordFailure(queueJob: Job<any>, error: Error): Promise<void> {
    let serializedPayload = '{}'
    try {
      serializedPayload = JSON.stringify(queueJob.data ?? {})
    }
    catch {
      serializedPayload = '{}'
    }

    try {
      await this.failedJobManager.log(
        this.options.connection,
        queueJob.queue.name,
        serializedPayload,
        error,
        queueJob.opts,
      )
    }
    catch (logErr) {
      this.logger.error(`Failed to persist failed job record for ${queueJob.id}: ${toError(logErr).message}`)
    }
  }

  private emit<K extends keyof WorkerEvents>(event: K, ...args: Parameters<WorkerEvents[K]>): void {
    emitSafely(this.emitter, event, args, this.logger)
  }

  private shouldStopDueToLimits(): boolean {
    const totalFinished = this.jobsProcessed + this.jobsFailed
    if (this.options.maxJobs > 0 && (totalFinished >= this.options.maxJobs || this.jobsDispatched >= this.options.maxJobs)) {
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

    // A worker that starts above the limit still gets something done before it is restarted
    if (this.options.memory > 0 && totalFinished > 0) {
      const memoryUsageMB = process.memoryUsage().rss / 1024 / 1024
      if (memoryUsageMB >= this.options.memory) {
        this.stopStatus = 12
        this.logger.warn(`Memory limit exceeded (RSS ${memoryUsageMB.toFixed(1)}MB >= ${this.options.memory}MB)`)
        this.emit('memoryExceeded')
        return true
      }
    }

    return false
  }

  private getQueues(): Queue<any>[] {
    const connection = this.manager.connection(this.options.connection)
    return this.options.queues.map(name => connection.queue(name))
  }

  /** Wait until there may be a job to run, or a limit of this worker is reached. */
  private async waitForWork(): Promise<void> {
    const idleMs = await idleTime(this.getQueues(), Math.max(1000, this.options.sleep)).catch(() => null)
    if (this.workPending || this.shouldStop) return
    const timeLeft = this.options.maxTime > 0
      ? this.startTime.getTime() + this.options.maxTime * 1000 - Date.now()
      : Number.POSITIVE_INFINITY
    await this.sleep(Math.min(idleMs ?? this.options.sleep, timeLeft))
  }

  /** Wait for `ms`, or until `sleepCancel()`. Keeps the process alive, as a waiting worker must. */
  private async sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    const timer = setTimeout(resolve, Math.max(1, ms))
    this.sleepCancel = resolve
    await promise
    clearTimeout(timer)
    if (this.sleepCancel === resolve) this.sleepCancel = null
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
      activeJobs: this.activeTasks.size,
      paused: this.paused,
      startTime: this.startTime,
      uptime: Math.floor((Date.now() - this.startTime.getTime()) / 1000),
      memoryUsage: Math.round((process.memoryUsage().rss / 1024 / 1024) * 100) / 100,
      isRunning: this.isRunning,
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop(0, { wait: true, close: true })
  }
}
