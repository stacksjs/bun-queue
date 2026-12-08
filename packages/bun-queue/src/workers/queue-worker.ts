import type { Job } from '../job'
import type { QueueManager } from '../queue-manager'
import type { DeadLetterQueueOptions, QueueDriverName, QueueManagerConfig } from '../types'
import { EventEmitter } from 'node:events'
import process from 'node:process'
import { scriptLoader } from '../commands'
import { FailedJobManager } from '../failed'
import { JobProcessor } from '../job-processor'
import { createLogger } from '../logger'
import { getQueueManager } from '../queue-manager'
import { backoffDelay, generateId, toError } from '../utils'

export type QueueSchedulingStrategy = 'priority' | 'round-robin' | 'weighted'

export interface WorkerOptions {
  connection?: string
  queue?: string | string[]
  name?: string
  concurrency?: number
  queueStrategy?: QueueSchedulingStrategy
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
  private readonly failedJobManager: FailedJobManager
  private readonly processor: JobProcessor
  private readonly emitter = new EventEmitter()
  private readonly weightedQueues: WeightedQueueEntry[]
  private readonly expandedWeightedOrder: string[]
  private readonly options: Required<Omit<WorkerOptions, 'queue'>> & { queues: string[] }
  private readonly logger = createLogger('queue-worker')

  private isRunning = false
  private paused = false
  private shouldStop = false
  private stopStatus = 0
  private workPromise: Promise<void> | null = null
  private sleepCancel: (() => void) | null = null
  private readonly activeTasks = new Set<Promise<void>>()
  private readonly activeControllers = new Set<AbortController>()
  private queueCursor = 0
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

    const managerCfg = this.manager.getConfig()
    const connConfig = this.manager.connection(options.connection).config
    const failedCfg = managerCfg.failed
    const failedDriver: QueueDriverName = failedCfg?.driver || connConfig.driver || 'redis'

    this.failedJobManager = new FailedJobManager(failedDriver, {
      prefix: failedCfg?.prefix,
      table: failedCfg?.table,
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

  pause(): void {
    this.paused = true
  }

  resume(): void {
    this.paused = false
    this.sleepCancel?.()
  }

  /**
   * Release the worker's owned `FailedJobManager` client cleanly.
   */
  close(): void {
    this.failedJobManager.close()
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
    this.startTime = new Date()

    this.logger.info(`Starting worker "${this.options.name}" on ${this.options.connection} (${this.options.queues.join(', ')})`)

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
                this.sleep(this.options.sleep),
              ])
              continue
            }
            if (this.options.stopWhenEmpty) {
              this.logger.info('No jobs available, stopping worker (stopWhenEmpty)')
              break
            }
            await this.sleep(this.options.sleep)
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
        this.isRunning = false
        this.workPromise = null
        this.emitter.emit('workerStopping', this.stopStatus)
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
      if (options.timeout && options.timeout > 0) {
        let timer: ReturnType<typeof setTimeout> | null = null
        try {
          await Promise.race([
            this.workPromise.catch(() => {}),
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                for (const c of this.activeControllers) c.abort(new Error('QueueWorker shutdown timeout'))
                resolve()
              }, options.timeout)
              if (typeof timer.unref === 'function') timer.unref()
            }),
          ])
        }
        finally {
          if (timer) clearTimeout(timer)
        }
      }
      else {
        await this.workPromise.catch(() => {})
      }
    }
    else if (!this.isRunning) {
      this.emitter.emit('workerStopping', status)
    }

    if (options.close) {
      this.close()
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
      const available = this.options.concurrency - this.activeTasks.size
      if (available <= 0 || this.shouldStop) break

      const queue = conn.queue(queueName)
      await queue.ensureReady()

      const leaseToken = generateId()
      const claimedAt = Date.now()
      const claimed = await scriptLoader.execCommand(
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
        ],
        [available.toString(), claimedAt.toString(), leaseToken, '100'],
      ) as string[]

      if (!claimed || claimed.length === 0) continue

      for (const jobId of claimed) {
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

        let task!: Promise<void>
        task = this.processClaimedJob(job, leaseToken).finally(() => {
          this.activeTasks.delete(task)
        })
        this.activeTasks.add(task)
        totalLaunched += 1
      }
    }

    return totalLaunched
  }

  private async processClaimedJob(queueJob: Job<any>, leaseToken: string): Promise<void> {
    this.emitter.emit('jobProcessing', queueJob)
    const timeout = queueJob.opts.timeout ?? this.options.timeout

    const abortController = new AbortController()
    queueJob.signal = abortController.signal
    this.activeControllers.add(abortController)

    // Heartbeat active jobs at lease / 3 so long jobs (>30s) are NEVER falsely stalled!
    const lease = Number(queueJob.opts.lease) > 0 ? Number(queueJob.opts.lease) : queueJob.queue.stalledThreshold
    const beatInterval = Math.max(100, Math.floor(lease / 3))
    let beatTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
      queueJob.heartbeat(leaseToken).then((alive) => {
        if (!alive) {
          if (beatTimer) {
            clearInterval(beatTimer)
            beatTimer = null
          }
          abortController.abort(new Error(`Lease lost for job ${queueJob.id}`))
        }
      }).catch((err) => {
        this.logger.warn(`Heartbeat failed for job ${queueJob.id}: ${toError(err).message}`)
      })
    }, beatInterval)
    if (typeof beatTimer.unref === 'function') beatTimer.unref()

    try {
      const result = await this.processor.processWithTimeout(queueJob, timeout)
      const completed = await queueJob.moveToCompleted(result, leaseToken)
      if (!completed) {
        this.logger.debug(`Skipped completion for job ${queueJob.id} (released, deleted, or lease lost)`)
        return
      }

      await queueJob.queue.onJobCompleted(queueJob)
      this.jobsProcessed += 1
      this.emitter.emit('jobProcessed', queueJob, result)
    }
    catch (rawError) {
      const error = toError(rawError)
      await this.handleJobException(queueJob, error, leaseToken)
    }
    finally {
      this.activeControllers.delete(abortController)
      if (beatTimer) {
        clearInterval(beatTimer)
        beatTimer = null
      }
    }
  }

  private async handleJobException(queueJob: Job<any>, error: Error, leaseToken: string): Promise<void> {
    // Support middleware release without burning an attempt
    const releaseAfterSeconds = (error as any)?.releaseAfterSeconds
    if (typeof releaseAfterSeconds === 'number' && Number.isFinite(releaseAfterSeconds) && releaseAfterSeconds >= 0) {
      const delayMs = Math.max(0, Math.floor(releaseAfterSeconds * 1000))
      if (delayMs > 0) {
        await queueJob.moveToDelayedRetry(error, Date.now() + delayMs, leaseToken, true)
      }
      else {
        await queueJob.retryImmediately(error, leaseToken, true)
      }
      this.emitter.emit('jobRetry', queueJob)
      return
    }

    const maxTries = queueJob.opts.attempts ?? this.options.maxTries
    const nextAttempt = queueJob.attemptsMade + 1

    if (nextAttempt < maxTries) {
      const configuredBackoff = queueJob.opts.backoff
      const delayMs = configuredBackoff
        ? backoffDelay(configuredBackoff, nextAttempt)
        : this.options.delay > 0
          ? this.options.delay
          : 0

      const retried = delayMs > 0
        ? await queueJob.moveToDelayedRetry(error, Date.now() + delayMs, leaseToken)
        : await queueJob.retryImmediately(error, leaseToken)
      if (retried) {
        this.emitter.emit('jobRetry', queueJob)
      }
      return
    }

    const failed = await queueJob.moveToFailed(error, undefined, leaseToken)
    if (!failed) {
      this.logger.debug(`Skipped terminal failure for job ${queueJob.id} (lease lost or job removed)`)
      return
    }

    await queueJob.queue.onJobFailed(queueJob)
    this.jobsFailed += 1

    // Honor Dead Letter Queue if configured on job or queue
    const perJobDlq = typeof queueJob.opts.deadLetter === 'object' && queueJob.opts.deadLetter !== null
      ? queueJob.opts.deadLetter as DeadLetterQueueOptions
      : undefined
    const useDeadLetter = queueJob.opts.deadLetter !== undefined
      ? (perJobDlq ? perJobDlq.enabled !== false : Boolean(queueJob.opts.deadLetter))
      : Boolean(queueJob.queue.getDefaultDeadLetterOptions()?.enabled)

    if (useDeadLetter) {
      await queueJob.queue.moveJobToDeadLetter(
        queueJob,
        `Failed after ${queueJob.attemptsMade} attempts: ${error.message}`,
        perJobDlq,
      ).catch(() => {})
    }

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
      queueJob.opts,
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
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        this.sleepCancel = null
        clearTimeout(t)
        resolve()
      }
      const t = setTimeout(finish, Math.max(1, ms))
      if (typeof t.unref === 'function') t.unref()
      this.sleepCancel = finish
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
      activeJobs: this.activeTasks.size,
      paused: this.paused,
      startTime: this.startTime,
      uptime: Math.floor((Date.now() - this.startTime.getTime()) / 1000),
      memoryUsage: Math.round((process.memoryUsage().heapUsed / 1024 / 1024) * 100) / 100,
      isRunning: this.isRunning,
    }
  }
}
