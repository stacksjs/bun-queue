import type { RedisClient } from 'bun'
import type { JobEvents } from './events'
import type { Job } from './job'
import type { JobOptions, JobStatus, PriorityLevel, PriorityQueueOptions, QueueConfig } from './types'
import { scriptLoader } from './commands'
import { createLogger } from './logger'
import { priorityArg, priorityScoreRange } from './priority'
import { Queue } from './queue'
import { DEFAULT_PRIORITY_LEVEL, MAX_PRIORITY_LEVELS } from './types'
import { mergeOptions } from './utils'

/**
 * PriorityQueue provides bounded-level priority scheduling directly on top of
 * Queue's native `prioritized` sorted set (`promoteAndClaim`) with zero mover
 * polling overhead and zero priority inversion.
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
   * Enforces rate limiting, atomic jobId deduplication, atomic dependency tracking,
   * and metrics tracking through the underlying Queue.
   */
  async add(data: T, options?: JobOptions): Promise<Job<T>> {
    const opts = mergeOptions(options, this.defaultJobOptions)
    const priority = opts.priority ?? this.defaultPriorityLevel

    if (!Number.isInteger(priority) || priority < 0 || priority >= this.priorityLevels) {
      throw new Error(`Priority level must be between 0 and ${this.priorityLevels - 1}`)
    }

    opts.priority = priority
    return this.baseQueue.add(data, opts)
  }

  /**
   * Change the priority of a job that has not started yet. Returns false for any other job.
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
    const updated = Number(await scriptLoader.execCommand(
      this.redisClient,
      'updatePriority',
      [
        this.getKey('prioritized'),
        this.getJobKey(jobId),
        this.getKey('waiting'),
        this.getKey('delayed'),
        this.getKey('delayed-priorities'),
        this.getKey('dependency-wait'),
        this.getKey('priority-seq'),
      ],
      [jobId, priorityArg(newPriority), newPriority.toString(), JSON.stringify(updatedOpts)],
    ))
    return updated === 1
  }

  /**
   * Process jobs in strict highest-to-lowest priority order.
   */
  process(concurrency: number, handler: (job: Job<T>, signal?: AbortSignal) => Promise<any>): void {
    this.baseQueue.process(concurrency, handler)
  }

  /**
   * Stop processing jobs and release all timers/resources.
   */
  async close(options?: { timeout?: number }): Promise<void> {
    await this.baseQueue.close(options)
  }

  async getJob(jobId: string): Promise<Job<T> | null> {
    return this.baseQueue.getJob(jobId)
  }

  async pause(options?: { waitForActive?: boolean, timeout?: number }): Promise<void> {
    return this.baseQueue.pause(options)
  }

  async resume(): Promise<void> {
    return this.baseQueue.resume()
  }

  async removeJob(jobId: string): Promise<void> {
    await this.baseQueue.removeJob(jobId)
  }

  /**
   * Get jobs by status with accurate slice pagination in priority order.
   */
  async getJobs(status: JobStatus, start = 0, end = -1): Promise<Job<T>[]> {
    return this.baseQueue.getJobs(status, start, end)
  }

  async getJobCounts(): Promise<Record<JobStatus, number>> {
    return this.baseQueue.getJobCounts()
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
   * Retained for backward compatibility; prioritized jobs are claimed directly by `promoteAndClaim`.
   */
  async moveJobsToWaiting(_batchSize = 100): Promise<void> {
    // No-op: native prioritized ZSET eliminates mover polling and priority inversion
  }

  async getPriorityCounts(): Promise<Record<PriorityLevel, number>> {
    const counts: Record<PriorityLevel, number> = {}
    const prioritizedKey = this.getKey('prioritized')
    const queries = Array.from({ length: this.priorityLevels }, (_, level) => {
      const [min, max] = priorityScoreRange(level)
      return this.redisClient.send('ZCOUNT', [prioritizedKey, min.toString(), max.toString()])
    })
    // Jobs of priority 0 wait in line with the jobs that have none
    const [waiting, ...results] = await Promise.all([this.redisClient.send('LLEN', [this.getKey('waiting')]), ...queries])
    for (let i = 0; i < this.priorityLevels; i++) {
      counts[i] = Number(results[i]) || 0
    }
    counts[0] += Number(waiting) || 0
    return counts
  }
}
