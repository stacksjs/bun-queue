import type { Queue } from './queue'
import type { DeadLetterQueueOptions, JobOptions } from './types'
import { scriptLoader } from './commands'
import { Job } from './job'
import { createLogger } from './logger'
import { normalizeHash, toError } from './utils'

export class DeadLetterQueue<T = any> {
  readonly name: string
  readonly originalQueue: Queue<T>
  readonly options: Required<DeadLetterQueueOptions>
  private readonly logger = createLogger('dlq')

  constructor(queue: Queue<T>, options: DeadLetterQueueOptions = {}) {
    this.originalQueue = queue
    if ('getLogLevel' in queue && typeof queue.getLogLevel === 'function') {
      this.logger.setLevel(queue.getLogLevel())
    }
    this.options = {
      queueSuffix: options.queueSuffix ?? '-dead-letter',
      maxRetries: options.maxRetries ?? 3,
      processFailed: options.processFailed ?? false,
      removeFromOriginalQueue: options.removeFromOriginalQueue ?? true,
      enabled: options.enabled ?? true,
    }
    this.name = `${queue.name}${this.options.queueSuffix}`
    this.logger.debug(`Dead letter queue ${this.name} initialized for queue ${queue.name}`)
  }

  private getListKey(): string {
    return `${this.originalQueue.keyPrefix}:dlq:${this.options.queueSuffix}:list`
  }

  private getDlqJobKey(jobId: string): string {
    return `${this.originalQueue.keyPrefix}:dlq:${this.options.queueSuffix}:job:${jobId}`
  }

  /**
   * Move a failed job to the dead letter queue, preserving its original options and timestamp.
   */
  async moveToDeadLetter(job: Job<T>, reason: string): Promise<void> {
    try {
      const dlqListKey = this.getListKey()
      const dlqJobKey = this.getDlqJobKey(job.id)
      const now = Date.now()

      await this.originalQueue.redisClient.send('HSET', [
        dlqJobKey,
        'id',
        job.id,
        'name',
        job.name || this.originalQueue.name,
        'data',
        JSON.stringify(job.data ?? null),
        'opts',
        JSON.stringify(job.opts ?? {}),
        'originalQueue',
        this.originalQueue.name,
        'failedReason',
        reason || job.failedReason || 'Unknown error',
        'stacktrace',
        JSON.stringify(job.stacktrace || []),
        'attemptsMade',
        String(job.attemptsMade || 0),
        'movedAt',
        now.toString(),
        'originalTimestamp',
        String(job.timestamp || now),
      ])

      // Deduplicate before pushing to DLQ list
      await this.originalQueue.redisClient.send('LREM', [dlqListKey, '0', job.id])
      await this.originalQueue.redisClient.send('LPUSH', [dlqListKey, job.id])

      if (this.options.removeFromOriginalQueue) {
        await this.originalQueue.removeJob(job.id)
      }

      this.originalQueue.events?.emitJobMovedToDeadLetter(job.id, this.name, reason)
      this.logger.info(`Job ${job.id} moved to dead letter queue ${this.name}: ${reason}`)
    }
    catch (err) {
      const error = toError(err)
      this.logger.error(`Error moving job ${job.id} to dead letter queue ${this.name}: ${error.message}`)
      throw error
    }
  }

  /**
   * Get jobs currently stored in the dead letter queue.
   */
  async getJobs(start = 0, end = -1): Promise<Job<T>[]> {
    try {
      const jobIds = await this.originalQueue.redisClient.send('LRANGE', [
        this.getListKey(),
        start.toString(),
        end.toString(),
      ]) as string[]

      if (!jobIds || jobIds.length === 0) {
        return []
      }

      const hydrated = await Promise.all(jobIds.map(async (jobId) => {
        const raw = await this.originalQueue.redisClient.send('HGETALL', [this.getDlqJobKey(jobId)])
        const jobObj = normalizeHash(raw)
        if (!jobObj) return null

        const job = new Job<T>(this.originalQueue, jobId)
        job.name = jobObj.name || this.originalQueue.name
        try {
          job.data = jobObj.data ? JSON.parse(jobObj.data) : ({} as T)
        }
        catch {
          job.data = {} as T
        }
        try {
          job.opts = jobObj.opts ? JSON.parse(jobObj.opts) : {}
        }
        catch {
          job.opts = {}
        }
        job.failedReason = jobObj.failedReason
        try {
          job.stacktrace = jobObj.stacktrace ? JSON.parse(jobObj.stacktrace) : []
        }
        catch {
          job.stacktrace = []
        }
        job.attemptsMade = Number.parseInt(jobObj.attemptsMade || '0', 10) || 0
        job.timestamp = Number.parseInt(jobObj.originalTimestamp || jobObj.movedAt || '0', 10) || 0
        job.finishedOn = Number.parseInt(jobObj.movedAt || '0', 10) || undefined
        return job
      }))

      return hydrated.filter((j): j is Job<T> => j !== null)
    }
    catch (err) {
      this.logger.error(`Error getting jobs from dead letter queue ${this.name}: ${toError(err).message}`)
      return []
    }
  }

  /**
   * Republish a job from the dead letter queue back to the original queue,
   * preserving original options and clearing any stale job hash fields.
   */
  async republishJob(jobId: string, options: { resetRetries?: boolean } = {}): Promise<Job<T> | null> {
    try {
      const dlqListKey = this.getListKey()
      const dlqJobKey = this.getDlqJobKey(jobId)

      // Atomically claim the job from the DLQ list so concurrent republishers cannot duplicate
      const claimed = Number(await this.originalQueue.redisClient.send('LREM', [dlqListKey, '0', jobId]))
      if (claimed === 0) {
        this.logger.warn(`Job ${jobId} not found in dead letter queue ${this.name}`)
        return null
      }

      const raw = await this.originalQueue.redisClient.send('HGETALL', [dlqJobKey])
      const jobObj = normalizeHash(raw)
      if (!jobObj) {
        return null
      }

      let data: T
      try {
        data = jobObj.data ? JSON.parse(jobObj.data) : ({} as T)
      }
      catch {
        data = {} as T
      }

      let originalOpts: JobOptions = {}
      try {
        originalOpts = jobObj.opts ? JSON.parse(jobObj.opts) : {}
      }
      catch {
        originalOpts = {}
      }

      // Clean any leftover original hash so stale finishedOn/failedReason cannot pollute the republished job
      await this.originalQueue.removeJob(jobId)

      const resetRetries = options.resetRetries ?? true
      const newJob = await this.originalQueue.add(data, {
        ...originalOpts,
        jobId,
      })

      if (!resetRetries) {
        const previousAttempts = Number.parseInt(jobObj.attemptsMade || '0', 10) || 0
        await this.originalQueue.redisClient.send('HSET', [
          this.originalQueue.getJobKey(newJob.id),
          'attemptsMade',
          previousAttempts.toString(),
        ])
        newJob.attemptsMade = previousAttempts
      }

      await this.originalQueue.redisClient.send('DEL', [dlqJobKey])

      this.originalQueue.events?.emitJobRepublishedFromDeadLetter(jobId, this.originalQueue.name)
      this.logger.info(`Republished job ${jobId} from dead letter queue ${this.name} to ${this.originalQueue.name}`)

      return newJob
    }
    catch (err) {
      const error = toError(err)
      this.logger.error(`Error republishing job ${jobId} from dead letter queue ${this.name}: ${error.message}`)
      throw error
    }
  }

  /**
   * Remove a specific job from the dead letter queue. Returns true only if it existed.
   */
  async removeJob(jobId: string): Promise<boolean> {
    try {
      const removedFromList = Number(await this.originalQueue.redisClient.send('LREM', [this.getListKey(), '0', jobId]))
      const deletedHash = Number(await this.originalQueue.redisClient.send('DEL', [this.getDlqJobKey(jobId)]))
      const existed = removedFromList > 0 || deletedHash > 0
      if (existed) {
        this.logger.debug(`Removed job ${jobId} from dead letter queue ${this.name}`)
      }
      return existed
    }
    catch (err) {
      this.logger.error(`Error removing job ${jobId} from dead letter queue ${this.name}: ${toError(err).message}`)
      return false
    }
  }

  /**
   * Atomically drain and delete all jobs currently in the dead letter queue in bounded batches,
   * never losing jobs added concurrently during clearing.
   */
  async clear(): Promise<void> {
    try {
      const dlqListKey = this.getListKey()
      const batchSize = 100

      while (true) {
        const popped = await scriptLoader.execCommand(
          this.originalQueue.redisClient,
          'dlqClearBatch',
          [dlqListKey],
          [batchSize.toString()],
        ) as string[]

        if (!popped || popped.length === 0) break

        const keysToDelete = popped.map(id => this.getDlqJobKey(id))
        await this.originalQueue.redisClient.send('DEL', keysToDelete)
        if (popped.length < batchSize) break
      }

      this.logger.info(`Cleared dead letter queue ${this.name}`)
    }
    catch (err) {
      const error = toError(err)
      this.logger.error(`Error clearing dead letter queue ${this.name}: ${error.message}`)
      throw error
    }
  }
}
