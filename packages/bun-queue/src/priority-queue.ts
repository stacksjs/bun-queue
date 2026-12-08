import type { RedisClient } from 'bun'
import type { JobEvents } from './events'
import type { JobOptions, JobStatus, PriorityLevel, PriorityQueueOptions, QueueConfig } from './types'
import { scriptLoader } from './commands'
import { Job } from './job'
import { createLogger } from './logger'
import { Queue } from './queue'
import { DEFAULT_PRIORITY_LEVEL, MAX_PRIORITY_LEVELS } from './types'
import { generateId, mergeOptions, toError } from './utils'

/**
 * PriorityQueue maintains separate priority buckets and drains higher priority
 * levels into the worker's waiting queue first using atomic Lua transfers.
 */
export class PriorityQueue<T = any> {
  name: string
  prefix: string
  redisClient: RedisClient
  keyPrefix: string
  events: JobEvents

  private readonly baseQueue: Queue<T>
  private readonly defaultJobOptions: JobOptions | undefined
  private readonly priorityLevels: number
  private readonly defaultPriorityLevel: number
  private readonly logger = createLogger('priority')
  private jobMoverTimer: ReturnType<typeof setInterval> | null = null
  private moverInFlight: Promise<void> | null = null
  private closed = false

  constructor(
    name: string,
    priorityOptions: PriorityQueueOptions = {},
    queueOptions?: QueueConfig,
  ) {
    this.baseQueue = new Queue<T>(name, queueOptions)
    this.defaultJobOptions = queueOptions?.defaultJobOptions

    this.name = this.baseQueue.name
    this.prefix = this.baseQueue.prefix
    this.redisClient = this.baseQueue.redisClient
    this.keyPrefix = this.baseQueue.keyPrefix
    this.events = this.baseQueue.events
    this.logger.setLevel(this.baseQueue.getLogLevel())

    this.priorityLevels = priorityOptions.levels ?? MAX_PRIORITY_LEVELS
    this.defaultPriorityLevel = priorityOptions.defaultLevel ?? DEFAULT_PRIORITY_LEVEL

    if (!Number.isInteger(this.priorityLevels) || this.priorityLevels <= 0) {
      throw new Error('Priority levels must be a positive integer')
    }

    if (!Number.isInteger(this.defaultPriorityLevel) || this.defaultPriorityLevel < 0 || this.defaultPriorityLevel >= this.priorityLevels) {
      throw new Error(`Default priority level must be between 0 and ${this.priorityLevels - 1}`)
    }

    this.logger.info(`Priority queue created with ${this.priorityLevels} priority levels, default level: ${this.defaultPriorityLevel}`)
  }

  /**
   * Add a job to the priority queue (higher numeric priority executes first).
   */
  async add(data: T, options?: JobOptions): Promise<Job<T>> {
    await this.baseQueue.ensureReady()

    const opts = mergeOptions(options, this.defaultJobOptions)
    const priority = opts.priority ?? this.defaultPriorityLevel

    if (!Number.isInteger(priority) || priority < 0 || priority >= this.priorityLevels) {
      throw new Error(`Priority level must be between 0 and ${this.priorityLevels - 1}`)
    }

    opts.priority = priority

    // Check queue rate limiter if configured
    const rateCheck = await this.baseQueue.isRateLimited(undefined, data)
    if (rateCheck.limited) {
      opts.delay = Math.max(opts.delay ?? 0, Math.max(rateCheck.resetIn, 1))
    }

    try {
      const jobId = opts.jobId || generateId()
      const timestamp = Date.now()
      const jobKey = this.getJobKey(jobId)

      if (opts.jobId && await this.redisClient.exists(jobKey)) {
        const existing = await this.getJob(jobId)
        if (existing) return existing
      }

      const dependencies = opts.dependsOn
        ? (Array.isArray(opts.dependsOn) ? opts.dependsOn : [opts.dependsOn])
        : undefined

      const delayMs = opts.delay && opts.delay > 0 ? opts.delay : 0
      const fields: string[] = [
        'id',
        jobId,
        'name',
        this.name,
        'data',
        JSON.stringify(data === undefined ? null : data),
        'timestamp',
        timestamp.toString(),
        'delay',
        delayMs.toString(),
        'opts',
        JSON.stringify(opts),
        'attemptsMade',
        '0',
        'stalledCount',
        '0',
        'progress',
        '0',
        'priority',
        priority.toString(),
      ]
      if (dependencies && dependencies.length > 0) {
        fields.push('dependencies', JSON.stringify(dependencies))
      }

      await this.redisClient.send('HSET', [jobKey, ...fields])

      let hasPendingDependency = false
      if (dependencies && dependencies.length > 0) {
        await this.redisClient.send('SADD', [this.getKey('dependency-wait'), jobId])
        for (const depId of dependencies) {
          await this.redisClient.send('SADD', [`${this.getJobKey(depId)}:dependents`, jobId])
        }
        for (const depId of dependencies) {
          const depJob = await this.getJob(depId)
          if (depJob && (!depJob.finishedOn || depJob.failedReason)) {
            hasPendingDependency = true
            break
          }
        }
        if (!hasPendingDependency) {
          await this.redisClient.send('SREM', [this.getKey('dependency-wait'), jobId])
        }
      }

      if (!hasPendingDependency) {
        if (delayMs > 0) {
          const processAt = timestamp + delayMs
          await this.redisClient.send('ZADD', [this.getKey('delayed'), processAt.toString(), jobId])
        }
        else {
          // FIFO uses RPUSH + LPOP; LIFO uses LPUSH + LPOP
          const pushCmd = opts.lifo ? 'LPUSH' : 'RPUSH'
          await this.redisClient.send(pushCmd, [this.getPriorityKey(priority), jobId])
        }
      }

      const job = new Job<T>(this.baseQueue, jobId)
      job.name = this.name
      job.data = data
      job.opts = opts
      job.delay = delayMs
      job.timestamp = timestamp
      job.dependencies = dependencies ? [...dependencies] : []

      this.events.emitJobAdded(jobId, this.name)
      if (delayMs > 0 && !hasPendingDependency) {
        this.events.emitJobDelayed(jobId, delayMs)
      }

      return job
    }
    catch (err) {
      const error = toError(err)
      this.logger.error(`Error adding job to priority queue ${this.name}: ${error.message}`)
      this.events.emitError(error)
      throw error
    }
  }

  /**
   * Atomically update a pending job's priority level (no wipe-and-rewrite races).
   */
  async updateJobPriority(jobId: string, newPriority: PriorityLevel): Promise<boolean> {
    await this.baseQueue.ensureReady()

    if (!Number.isInteger(newPriority) || newPriority < 0 || newPriority >= this.priorityLevels) {
      throw new Error(`Priority level must be between 0 and ${this.priorityLevels - 1}`)
    }

    const job = await this.getJob(jobId)
    if (!job) return false

    const oldPriority = job.opts.priority ?? this.defaultPriorityLevel
    if (oldPriority === newPriority) return true

    const updatedOpts = { ...job.opts, priority: newPriority }
    const moved = await scriptLoader.execCommand(
      this.redisClient,
      'changePriority',
      [
        this.getPriorityKey(oldPriority),
        this.getPriorityKey(newPriority),
        this.getJobKey(jobId),
      ],
      [jobId, JSON.stringify(updatedOpts), job.opts.lifo ? '1' : '0'],
    )

    if (Number(moved) === 1) {
      await this.redisClient.send('HSET', [this.getJobKey(jobId), 'priority', newPriority.toString()])
      return true
    }

    return false
  }

  /**
   * Process jobs in strict highest-to-lowest priority order.
   */
  process(concurrency: number, handler: (job: Job<T>) => Promise<any>): void {
    // Drain initial priority buckets before starting the worker so highest-priority
    // jobs are immediately available in strict order
    void this.moveJobsToWaiting().then(() => {
      if (this.closed) return
      this.baseQueue.process(concurrency, handler)
      this.startJobMover()
    })
  }

  /**
   * Stop processing jobs and release all timers/resources.
   */
  async close(): Promise<void> {
    this.closed = true

    if (this.jobMoverTimer) {
      clearInterval(this.jobMoverTimer)
      this.jobMoverTimer = null
    }

    if (this.moverInFlight) {
      await this.moverInFlight.catch(() => {})
    }

    await this.baseQueue.close()
  }

  async getJob(jobId: string): Promise<Job<T> | null> {
    return this.baseQueue.getJob(jobId)
  }

  async pause(): Promise<void> {
    return this.baseQueue.pause()
  }

  async resume(): Promise<void> {
    return this.baseQueue.resume()
  }

  async removeJob(jobId: string): Promise<void> {
    await this.baseQueue.ensureReady()
    await Promise.all(
      Array.from({ length: this.priorityLevels }, (_, p) =>
        this.redisClient.send('LREM', [this.getPriorityKey(p), '0', jobId])),
    )
    await this.baseQueue.removeJob(jobId)
  }

  /**
   * Get jobs by status with accurate slice pagination across priority levels.
   */
  async getJobs(status: JobStatus, start = 0, end = -1): Promise<Job<T>[]> {
    if (status !== 'waiting') {
      return this.baseQueue.getJobs(status, start, end)
    }

    // Collect waiting job IDs in priority order (already-staged waiting first, then priority levels high -> low)
    const allIds: string[] = []
    const stagedIds = await this.redisClient.send('LRANGE', [this.getKey('waiting'), '0', '-1']) as string[]
    if (stagedIds?.length) allIds.push(...stagedIds)

    for (let priority = this.priorityLevels - 1; priority >= 0; priority--) {
      const bucketIds = await this.redisClient.send('LRANGE', [this.getPriorityKey(priority), '0', '-1']) as string[]
      if (bucketIds?.length) allIds.push(...bucketIds)
    }

    const len = allIds.length
    if (len === 0) return []
    const s = start < 0 ? Math.max(0, len + start) : start
    const e = end < 0 ? len + end : Math.min(len - 1, end)
    if (s > e || s >= len) return []

    const pageIds = allIds.slice(s, e + 1)
    const jobs = await Promise.all(pageIds.map(id => this.getJob(id)))
    return jobs.filter((j): j is Job<T> => j !== null)
  }

  async getJobCounts(): Promise<Record<JobStatus, number>> {
    const counts = await this.baseQueue.getJobCounts()
    const bucketCounts = await Promise.all(
      Array.from({ length: this.priorityLevels }, (_, p) =>
        this.redisClient.send('LLEN', [this.getPriorityKey(p)])),
    )

    let priorityWaiting = 0
    for (const c of bucketCounts) {
      priorityWaiting += Number(c) || 0
    }
    counts.waiting += priorityWaiting
    return counts
  }

  async empty(): Promise<void> {
    await this.baseQueue.empty()
  }

  async ping(): Promise<boolean> {
    return this.baseQueue.ping()
  }

  getKey(name: string): string {
    return this.baseQueue.getKey(name)
  }

  getJobKey(jobId: string): string {
    return this.baseQueue.getJobKey(jobId)
  }

  getPriorityKey(level: PriorityLevel): string {
    return `${this.keyPrefix}:priority:${level}`
  }

  /**
   * Atomically drain priority buckets from highest to lowest into `waiting`
   * using `LPOP` -> `RPUSH`, ensuring highest priority executes FIRST with zero data loss.
   */
  async moveJobsToWaiting(batchSize = 100): Promise<void> {
    if (this.closed) return
    try {
      for (let priority = this.priorityLevels - 1; priority >= 0; priority--) {
        if (this.closed) break
        await scriptLoader.execCommand(
          this.redisClient,
          'priorityMoveBatch',
          [this.getPriorityKey(priority), this.getKey('waiting')],
          [batchSize.toString()],
        )
      }
    }
    catch (err) {
      this.logger.error(`Error moving priority jobs to waiting: ${toError(err).message}`)
    }
  }

  private startJobMover(): void {
    if (this.jobMoverTimer) {
      clearInterval(this.jobMoverTimer)
      this.jobMoverTimer = null
    }

    this.jobMoverTimer = setInterval(() => {
      if (this.closed || this.moverInFlight) return
      const run = this.moveJobsToWaiting().finally(() => {
        if (this.moverInFlight === run) {
          this.moverInFlight = null
        }
      })
      this.moverInFlight = run
    }, 20)

    if (typeof this.jobMoverTimer.unref === 'function') {
      this.jobMoverTimer.unref()
    }
  }

  async getPriorityCounts(): Promise<Record<PriorityLevel, number>> {
    const counts: Record<PriorityLevel, number> = {}
    const lengths = await Promise.all(
      Array.from({ length: this.priorityLevels }, (_, p) =>
        this.redisClient.send('LLEN', [this.getPriorityKey(p)])),
    )
    for (let i = 0; i < this.priorityLevels; i++) {
      counts[i] = Number(lengths[i]) || 0
    }
    return counts
  }
}
