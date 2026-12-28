import type { Queue } from './queue'
import type { DeadLetterQueueOptions, JobOptions } from './types'
import { scriptLoader } from './commands'
import { Job } from './job'
import { createLogger } from './logger'
import { normalizeHash, toError, withoutSubmissionLimits } from './utils'

export interface RepublishOptions {
  resetRetries?: boolean
  /** Strip stale `delay` from original options (default: true). */
  stripDelay?: boolean
  /** Strip stale `dependsOn` from original options (default: true). */
  stripDependencies?: boolean
  /** Strip stale `repeat` schedule config from original options (default: true). */
  stripRepeat?: boolean
}

export class DeadLetterQueue<T = any> {
  readonly name: string
  readonly originalQueue: Queue<T>
  readonly options: Required<Omit<DeadLetterQueueOptions, 'ttlSeconds' | 'maxSize'>> & Pick<DeadLetterQueueOptions, 'ttlSeconds' | 'maxSize'>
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
      ttlSeconds: options.ttlSeconds,
      maxSize: options.maxSize,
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
   * Return the number of jobs currently in the dead letter queue.
   * When `ttlSeconds` is configured, prunes expired ghost IDs first so counts stay accurate.
   */
  async count(): Promise<number> {
    if (this.options.ttlSeconds && this.options.ttlSeconds > 0) {
      await this.pruneExpired()
    }
    const len = await this.originalQueue.redisClient.send('LLEN', [this.getListKey()])
    return Number(len) || 0
  }

  /**
   * Scan the DLQ list in bounded chunks and remove any ghost IDs whose hash has expired or been deleted.
   */
  async pruneExpired(): Promise<number> {
    const dlqListKey = this.getListKey()
    const jobIds = await this.originalQueue.redisClient.send('LRANGE', [dlqListKey, '0', '-1']) as string[]
    if (!jobIds || jobIds.length === 0) return 0

    let pruned = 0
    const chunkSize = 50
    for (let i = 0; i < jobIds.length; i += chunkSize) {
      const slice = jobIds.slice(i, i + chunkSize)
      const existsFlags = await Promise.all(
        slice.map(id => this.originalQueue.redisClient.exists(this.getDlqJobKey(id))),
      )
      for (let j = 0; j < slice.length; j++) {
        if (!existsFlags[j]) {
          const removed = Number(await this.originalQueue.redisClient.send('LREM', [dlqListKey, '0', slice[j]]))
          if (removed > 0) pruned += 1
        }
      }
    }
    return pruned
  }

  /**
   * Fetch a single job from the dead letter queue by ID.
   */
  async getJob(jobId: string): Promise<Job<T> | null> {
    const raw = await this.originalQueue.redisClient.send('HGETALL', [this.getDlqJobKey(jobId)])
    const jobObj = normalizeHash(raw)
    if (!jobObj) return null
    return this.hydrateDlqJob(jobId, jobObj)
  }

  private hydrateDlqJob(jobId: string, jobObj: Record<string, string>): Job<T> {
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
  }

  /**
   * Move a failed job to the dead letter queue, preserving its original options and timestamp,
   * and enforcing optional `ttlSeconds` and `maxSize` bounds.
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

      if (this.options.ttlSeconds && this.options.ttlSeconds > 0) {
        await this.originalQueue.redisClient.send('EXPIRE', [dlqJobKey, Math.ceil(this.options.ttlSeconds).toString()])
      }

      // Atomically deduplicate, push to DLQ list, and enforce optional maxSize cap
      const cap = this.options.maxSize !== undefined && this.options.maxSize > 0
        ? Math.floor(this.options.maxSize)
        : 0
      const evicted = await scriptLoader.execCommand(
        this.originalQueue.redisClient,
        'dlqPushWithCap',
        [dlqListKey],
        [job.id, cap.toString()],
      ) as string[]
      if (Array.isArray(evicted) && evicted.length > 0) {
        const chunkSize = 200
        for (let i = 0; i < evicted.length; i += chunkSize) {
          await this.originalQueue.redisClient.send('DEL', evicted.slice(i, i + chunkSize).map(id => this.getDlqJobKey(id)))
        }
      }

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
   * Get jobs currently stored in the dead letter queue (chunked hydration + lazy ghost pruning).
   */
  async getJobs(start = 0, end = -1): Promise<Job<T>[]> {
    try {
      const dlqListKey = this.getListKey()
      const jobIds = await this.originalQueue.redisClient.send('LRANGE', [
        dlqListKey,
        start.toString(),
        end.toString(),
      ]) as string[]

      if (!jobIds || jobIds.length === 0) {
        return []
      }

      const out: Job<T>[] = []
      const ghostIds: string[] = []
      const chunkSize = 50
      for (let i = 0; i < jobIds.length; i += chunkSize) {
        const slice = jobIds.slice(i, i + chunkSize)
        const hydrated = await Promise.all(slice.map(async (jobId) => {
          const raw = await this.originalQueue.redisClient.send('HGETALL', [this.getDlqJobKey(jobId)])
          const jobObj = normalizeHash(raw)
          if (!jobObj) return { jobId, job: null }
          return { jobId, job: this.hydrateDlqJob(jobId, jobObj) }
        }))
        for (const entry of hydrated) {
          if (entry.job) out.push(entry.job)
          else ghostIds.push(entry.jobId)
        }
      }

      if (ghostIds.length > 0) {
        await Promise.all(ghostIds.map(id =>
          this.originalQueue.redisClient.send('LREM', [dlqListKey, '0', id]).catch(() => {}),
        ))
      }

      return out
    }
    catch (err) {
      this.logger.error(`Error getting jobs from dead letter queue ${this.name}: ${toError(err).message}`)
      return []
    }
  }

  /**
   * Republish a job from the dead letter queue back to the original queue.
   * Restores the job back into the DLQ list if re-enqueue fails (zero data loss)
   * and strips stale `delay`/`dependsOn` by default. The republished job starts without the
   * original deduplication and TTL.
   */
  async republishJob(jobId: string, options: RepublishOptions = {}): Promise<Job<T> | null> {
    const dlqListKey = this.getListKey()
    const dlqJobKey = this.getDlqJobKey(jobId)
    let claimedFromList = false

    try {
      // Atomically claim the job from the DLQ list so concurrent republishers cannot duplicate
      const claimed = Number(await this.originalQueue.redisClient.send('LREM', [dlqListKey, '0', jobId]))
      if (claimed === 0) {
        this.logger.warn(`Job ${jobId} not found in dead letter queue ${this.name}`)
        return null
      }
      claimedFromList = true

      const raw = await this.originalQueue.redisClient.send('HGETALL', [dlqJobKey])
      const jobObj = normalizeHash(raw)
      if (!jobObj) {
        claimedFromList = false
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

      const republishOpts: JobOptions = { ...withoutSubmissionLimits(originalOpts), jobId }
      if (options.stripDelay !== false) {
        delete republishOpts.delay
      }
      if (options.stripDependencies !== false) {
        delete republishOpts.dependsOn
      }
      if (options.stripRepeat !== false) {
        delete republishOpts.repeat
      }

      // Clean any leftover original hash so stale finishedOn/failedReason cannot pollute the republished job
      await this.originalQueue.removeJob(jobId)

      const resetRetries = options.resetRetries ?? true
      const previousAttempts = Number.parseInt(jobObj.attemptsMade || '0', 10) || 0
      // Write initial attemptsMade atomically BEFORE the job enters :waiting to avoid worker race
      const newJob = resetRetries
        ? await this.originalQueue.add(data, republishOpts)
        : await this.originalQueue.addWithInitialAttempts(data, republishOpts, previousAttempts)
      claimedFromList = false

      await this.originalQueue.redisClient.send('DEL', [dlqJobKey])

      this.originalQueue.events?.emitJobRepublishedFromDeadLetter(jobId, this.originalQueue.name)
      this.logger.info(`Republished job ${jobId} from dead letter queue ${this.name} to ${this.originalQueue.name}`)

      return newJob
    }
    catch (err) {
      // Roll back DLQ list membership if we claimed it and failed before enqueue succeeded
      if (claimedFromList) {
        await this.originalQueue.redisClient.send('LPUSH', [dlqListKey, jobId]).catch(() => {})
      }
      const error = toError(err)
      this.logger.error(`Error republishing job ${jobId} from dead letter queue ${this.name}: ${error.message}`)
      throw error
    }
  }

  /**
   * Republish a specific batch of DLQ job IDs.
   */
  async republishBatch(jobIds: string[], options: RepublishOptions = {}): Promise<{ republished: number, failed: number }> {
    let republished = 0
    let failed = 0
    for (const id of jobIds) {
      try {
        const job = await this.republishJob(id, options)
        if (job) republished += 1
        else failed += 1
      }
      catch {
        failed += 1
      }
    }
    return { republished, failed }
  }

  /**
   * Republish up to `limit` (or all) jobs currently in the dead letter queue.
   */
  async republishAll(options: RepublishOptions & { limit?: number } = {}): Promise<{ republished: number, failed: number }> {
    const end = options.limit && options.limit > 0 ? options.limit - 1 : -1
    const jobIds = await this.originalQueue.redisClient.send('LRANGE', [
      this.getListKey(),
      '0',
      end.toString(),
    ]) as string[]
    if (!jobIds || jobIds.length === 0) return { republished: 0, failed: 0 }
    return this.republishBatch(jobIds, options)
  }

  /**
   * Remove DLQ entries moved more than `maxAgeMs` milliseconds ago.
   */
  async pruneOlderThan(maxAgeMs: number): Promise<number> {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return 0
    const cutoff = Date.now() - maxAgeMs
    const jobs = await this.getJobs()
    let pruned = 0
    for (const job of jobs) {
      const movedAt = job.finishedOn ?? job.timestamp
      if (movedAt && movedAt < cutoff) {
        if (await this.removeJob(job.id)) pruned += 1
      }
    }
    return pruned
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
