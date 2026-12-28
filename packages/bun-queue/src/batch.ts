import type { RedisClient } from 'bun'
import type { Job } from './job'
import type { Queue } from './queue'
import type { Batch, BatchOptions, JobStatus } from './types'
import { scriptLoader } from './commands'
import { JobCancelledError } from './errors'
import { afterFailure, untilAborted } from './job-execution'
import { createLogger } from './logger'
import { backoffDelay, generateId, normalizeHash, toError } from './utils'

export class BatchProcessor<T = any> {
  private readonly queue: Queue<T>
  private readonly redisClient: RedisClient
  private readonly logger = createLogger('batch')
  private readonly defaultTtlSeconds: number
  private readonly activeControllers = new Map<string, AbortController>()

  constructor(queue: Queue<T>, options: { ttlSeconds?: number } = {}) {
    this.queue = queue
    this.redisClient = queue.redisClient
    this.defaultTtlSeconds = options.ttlSeconds ?? 7 * 24 * 60 * 60 // 7 days default retention
    if ('getLogLevel' in queue && typeof queue.getLogLevel === 'function') {
      this.logger.setLevel(queue.getLogLevel())
    }
  }

  /**
   * Create a new batch of jobs stored in Redis without enqueuing them on normal `waiting`,
   * preserving exact input order via a Redis List.
   */
  async createBatch(jobsData: T[], options?: BatchOptions): Promise<Batch<T>> {
    await this.queue.ensureReady()
    const batchId = generateId()
    const timestamp = Date.now()
    const opts: BatchOptions = { ...options }

    const batchKey = this.getBatchKey(batchId)
    const batchJobsKey = this.getBatchJobsKey(batchId)
    const createdJobs: Job<T>[] = []

    try {
      // Strip any top-level jobId so individual batch jobs never collide on the same key
      const { jobId: _ignoredJobId, batchSize: _bs, processTimeout: _pt, ...perJobOpts } = opts

      // Create batch jobs in bounded parallel chunks while preserving exact input order
      const createChunkSize = 25
      for (let i = 0; i < jobsData.length; i += createChunkSize) {
        const slice = jobsData.slice(i, i + createChunkSize)
        const batchChunk = await Promise.all(
          slice.map(jobData => this.queue.addBatchJob(jobData, perJobOpts)),
        )
        createdJobs.push(...batchChunk)
      }

      const jobIds = createdJobs.map(j => j.id)

      await this.redisClient.send('HSET', [
        batchKey,
        'id',
        batchId,
        'timestamp',
        timestamp.toString(),
        'status',
        'waiting',
        'progress',
        '0',
        'opts',
        JSON.stringify(opts),
      ])

      // Store ordered job IDs in a Redis List in bounded chunks
      const chunkSize = 200
      for (let i = 0; i < jobIds.length; i += chunkSize) {
        await this.redisClient.send('RPUSH', [batchJobsKey, ...jobIds.slice(i, i + chunkSize)])
      }

      await this.redisClient.send('SADD', [this.getBatchesSetKey(), batchId])

      if (this.defaultTtlSeconds > 0) {
        const ttlStr = Math.ceil(this.defaultTtlSeconds).toString()
        await this.redisClient.send('EXPIRE', [batchKey, ttlStr])
        if (jobIds.length > 0) {
          await this.redisClient.send('EXPIRE', [batchJobsKey, ttlStr])
          // Expire individual batch job hashes along with the batch so they never leak indefinitely
          const expireChunkSize = 50
          for (let i = 0; i < jobIds.length; i += expireChunkSize) {
            await Promise.all(
              jobIds.slice(i, i + expireChunkSize).map(id =>
                this.redisClient.send('EXPIRE', [this.queue.getJobKey(id), ttlStr]),
              ),
            )
          }
        }
      }

      this.queue.events.emitBatchAdded(batchId, jobIds)
      this.logger.debug(`Created batch ${batchId} with ${jobIds.length} jobs`)

      return {
        id: batchId,
        jobs: createdJobs,
        opts,
        timestamp,
        status: 'waiting',
        progress: 0,
      }
    }
    catch (err) {
      // Full rollback of jobs AND batch metadata/set keys
      for (const job of createdJobs) {
        await this.queue.removeJob(job.id).catch(() => {})
      }
      await this.redisClient.send('DEL', [batchKey, batchJobsKey]).catch(() => {})
      await this.redisClient.send('SREM', [this.getBatchesSetKey(), batchId]).catch(() => {})
      throw toError(err)
    }
  }

  /**
   * Process a batch in chunks of `batchSize` jobs. A chunk whose handler fails is tried again as
   * often as the `attempts` of the batch say (default: once in all), after its `backoff`. When it
   * failed for good, so do the jobs that are left, while the chunks before it stay completed.
   *
   * Only one caller can process a batch at a time. If its process dies, the batch can be processed
   * again once it has been silent for the `stalledThreshold` of the queue, from where it stopped.
   */
  async processBatch<R = any>(
    batchId: string,
    handler: (jobs: Job<T>[], signal?: AbortSignal) => Promise<R[]>,
  ): Promise<R[]> {
    await this.queue.ensureReady()
    const token = generateId()
    const claimed = Number(await scriptLoader.execCommand(
      this.redisClient,
      'batchClaim',
      [this.getBatchKey(batchId)],
      [String(Date.now()), token, String(this.queue.stalledThreshold)],
    ))
    const batch = await this.getBatch(batchId)
    if (!batch) throw new Error(`Batch ${batchId} not found`)
    if (claimed !== 1) throw new Error(`Batch ${batchId} cannot be processed from status "${batch.status}"`)

    const { jobs, opts } = batch as Batch<T> & { jobs: Job<T>[] }
    const controller = new AbortController()
    const { signal } = controller
    this.activeControllers.set(batchId, controller)
    const heartbeat = this.startHeartbeat(batchId, token, controller)
    const timeout = opts.processTimeout && opts.processTimeout > 0
      ? setTimeout(() => controller.abort(new Error(`Batch ${batchId} timed out after ${opts.processTimeout}ms`)), opts.processTimeout)
      : undefined
    timeout?.unref()

    // Some are if a process died while processing the batch
    const isDone = (job: Job<T>): boolean => job.finishedOn !== undefined
    try {
      const results: R[] = jobs.filter(isDone).map(job => job.returnvalue)
      const rest = jobs.filter(job => !isDone(job))
      const chunkSize = opts.batchSize && opts.batchSize > 0 ? Math.floor(opts.batchSize) : Math.max(1, rest.length)
      for (let i = 0; i < rest.length; i += chunkSize) {
        const chunk = rest.slice(i, i + chunkSize)
        const returned = await this.runChunk(chunk, opts, handler, signal)
        for (const [j, job] of chunk.entries()) {
          await job.moveToCompleted(returned[j] ?? null)
          await this.queue.onJobCompleted(job)
        }
        results.push(...returned)
        await this.setBatchProgress(batchId, Math.round((jobs.filter(isDone).length / jobs.length) * 100))
        signal.throwIfAborted()
      }

      const status = await this.finish(batchId, 'completed', token)
      if (status !== 'completed') throw new Error(`Batch ${batchId} is ${status}`)
      this.queue.events.emitBatchCompleted(batchId, results)
      return results
    }
    catch (rawError) {
      const error = toError(rawError)
      const status = await this.finish(batchId, 'failed', token, error.message)
      if (!signal.aborted) controller.abort(error)
      // Another process has taken over the batch and its jobs
      if (status === 'lost') throw error

      const reason = status === 'cancelled' ? new JobCancelledError(error.message) : error
      for (const job of jobs) {
        if (!isDone(job)) await this.failJob(job, reason)
      }
      this.queue.events.emitBatchFailed(batchId, [error])
      throw error
    }
    finally {
      clearInterval(heartbeat)
      clearTimeout(timeout)
      if (this.activeControllers.get(batchId) === controller) this.activeControllers.delete(batchId)
    }
  }

  private async runChunk<R>(
    chunk: Job<T>[],
    opts: BatchOptions,
    handler: (jobs: Job<T>[], signal?: AbortSignal) => Promise<R[]>,
    signal: AbortSignal,
  ): Promise<R[]> {
    for (let attempt = 1; ; attempt++) {
      try {
        const returned = await untilAborted(signal, (async () => handler(chunk, signal))())
        return Array.isArray(returned) ? returned : []
      }
      catch (rawError) {
        const error = toError(rawError)
        if (signal.aborted || (error as { isTerminal?: boolean }).isTerminal || attempt >= (opts.attempts ?? 1)) throw error
        const delay = backoffDelay(opts.backoff, attempt)
        this.logger.warn(`A chunk failed and will be tried again in ${delay}ms: ${error.message}`)
        for (const job of chunk) {
          job.attemptsMade = Number(await this.redisClient.send('HINCRBY', [this.queue.getJobKey(job.id), 'attemptsMade', '1']))
          this.queue.events.emitJobRetried(job.id, job.attemptsMade)
        }
        await untilAborted(signal, Bun.sleep(delay))
      }
    }
  }

  /** Fail a job of the batch for good, which includes dead-lettering. */
  private async failJob(job: Job<T>, error: Error): Promise<void> {
    try {
      if (await job.moveToFailed(error)) await afterFailure(job, error, this.logger)
    }
    catch (err) {
      this.logger.error(`Could not fail job ${job.id}: ${toError(err).message}`)
    }
  }

  /** Show that the batch is being processed, and stop when it was cancelled or taken over by another process. */
  private startHeartbeat(batchId: string, token: string, controller: AbortController): ReturnType<typeof setInterval> {
    const timer = setInterval(async () => {
      try {
        const status = await scriptLoader.execCommand(
          this.redisClient,
          'batchHeartbeat',
          [this.getBatchKey(batchId)],
          [String(Date.now()), token],
        ) as string
        if (status === 'active') return
        const reason = status === 'cancelled' ? await this.redisClient.send('HGET', [this.getBatchKey(batchId), 'error']) : null
        controller.abort(new Error(reason || `Batch ${batchId} is ${status}`))
      }
      catch (err) {
        this.logger.warn(`Heartbeat of batch ${batchId} failed: ${toError(err).message}`)
      }
    }, Math.max(10, Math.floor(this.queue.stalledThreshold / 3)))
    timer.unref()
    return timer
  }

  /**
   * End a batch that has not ended, as the holder of `token` or, without one, as anyone.
   * Returns the status it has now, or 'lost' if another process holds it.
   */
  private async finish(batchId: string, status: 'completed' | 'failed' | 'cancelled', token = '', error = ''): Promise<string> {
    return await scriptLoader.execCommand(
      this.redisClient,
      'batchFinish',
      [this.getBatchKey(batchId)],
      [status, String(Date.now()), token, error],
    ) as string
  }

  /**
   * Cancel a batch that has not ended. If it is being processed, in any process, its signal aborts.
   */
  async cancelBatch(batchId: string, reason = 'Batch cancelled'): Promise<boolean> {
    const before = await this.redisClient.send('HGET', [this.getBatchKey(batchId), 'status'])
    if (before !== 'waiting' && before !== 'active') return false
    if (await this.finish(batchId, 'cancelled', '', reason) !== 'cancelled') return false

    this.activeControllers.get(batchId)?.abort(new Error(reason))
    if (before === 'waiting') {
      for (const job of await this.getBatchJobs(batchId)) await this.failJob(job, new JobCancelledError(reason))
    }

    this.logger.info(`Cancelled batch ${batchId}: ${reason}`)
    return true
  }

  /**
   * Get all jobs in a batch in exact creation order (chunked hydration).
   */
  async getBatchJobs(batchId: string): Promise<Job<T>[]> {
    const jobIds = await this.redisClient.send('LRANGE', [this.getBatchJobsKey(batchId), '0', '-1']) as string[]
    if (!jobIds || jobIds.length === 0) return []

    const out: Job<T>[] = []
    const chunkSize = 50
    for (let i = 0; i < jobIds.length; i += chunkSize) {
      const hydrated = await Promise.all(jobIds.slice(i, i + chunkSize).map(id => this.queue.getJob(id)))
      for (const job of hydrated) {
        if (job) out.push(job)
      }
    }
    return out
  }

  /**
   * Get batch metadata and ordered jobs.
   */
  async getBatch(batchId: string): Promise<Batch<T> | null> {
    const batchKey = this.getBatchKey(batchId)
    const raw = await this.redisClient.send('HGETALL', [batchKey])
    const batchData = normalizeHash(raw)
    if (!batchData) return null

    const jobs = await this.getBatchJobs(batchId)
    let opts: BatchOptions = {}
    try {
      opts = batchData.opts ? JSON.parse(batchData.opts) : {}
    }
    catch {
      opts = {}
    }

    return {
      id: batchId,
      jobs,
      opts,
      timestamp: Number.parseInt(batchData.timestamp || '0', 10) || 0,
      status: (batchData.status as Batch<T>['status']) || 'waiting',
      processingAt: batchData.processingAt ? Number.parseInt(batchData.processingAt, 10) : undefined,
      finishedAt: batchData.finishedAt ? Number.parseInt(batchData.finishedAt, 10) : undefined,
      progress: batchData.progress !== undefined ? Number.parseInt(batchData.progress, 10) || 0 : undefined,
      error: batchData.error || undefined,
    }
  }

  /**
   * List all batches tracked on this queue, pruning expired/missing IDs from `:batches`.
   */
  async getAllBatches(): Promise<Batch<T>[]> {
    const batchIds = await this.redisClient.send('SMEMBERS', [this.getBatchesSetKey()]) as string[]
    if (!batchIds || batchIds.length === 0) return []

    const out: Batch<T>[] = []
    const expiredIds: string[] = []
    const chunkSize = 25
    for (let i = 0; i < batchIds.length; i += chunkSize) {
      const slice = batchIds.slice(i, i + chunkSize)
      const results = await Promise.all(slice.map(id => this.getBatch(id)))
      for (let j = 0; j < slice.length; j++) {
        if (results[j]) out.push(results[j]!)
        else expiredIds.push(slice[j])
      }
    }

    if (expiredIds.length > 0) {
      await this.redisClient.send('SREM', [this.getBatchesSetKey(), ...expiredIds]).catch(() => {})
    }

    return out
  }

  /**
   * Update progress for an existing batch (0–100).
   */
  async setBatchProgress(batchId: string, progress: number): Promise<void> {
    if (!Number.isFinite(progress) || progress < 0 || progress > 100) {
      throw new Error('Batch progress must be a finite number between 0 and 100')
    }

    const batchKey = this.getBatchKey(batchId)
    const exists = await this.redisClient.exists(batchKey)
    if (!exists) {
      throw new Error(`Batch ${batchId} not found`)
    }

    await this.redisClient.send('HSET', [batchKey, 'progress', Math.round(progress).toString()])
    this.queue.events.emitBatchProgress(batchId, Math.round(progress))
  }

  async removeBatch(batchId: string): Promise<void> {
    const batchKey = this.getBatchKey(batchId)
    const batchJobsKey = this.getBatchJobsKey(batchId)
    const jobIds = await this.redisClient.send('LRANGE', [batchJobsKey, '0', '-1']) as string[]

    if (jobIds?.length) {
      await this.queue.bulkRemove(jobIds)
    }

    await this.redisClient.send('DEL', [batchKey, batchJobsKey])
    await this.redisClient.send('SREM', [this.getBatchesSetKey(), batchId])
    this.logger.debug(`Removed batch ${batchId}`)
  }

  private getBatchKey(batchId: string): string {
    return `${this.queue.keyPrefix}:batch:${batchId}`
  }

  private getBatchJobsKey(batchId: string): string {
    return `${this.queue.keyPrefix}:batch:${batchId}:jobs`
  }

  private getBatchesSetKey(): string {
    return `${this.queue.keyPrefix}:batches`
  }
}
