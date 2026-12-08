import type { RedisClient } from 'bun'
import type { Job } from './job'
import type { Queue } from './queue'
import type { Batch, BatchOptions, JobStatus } from './types'
import { scriptLoader } from './commands'
import { createLogger } from './logger'
import { generateId, normalizeHash, toError } from './utils'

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
   * Atomically claim and process a batch (honoring `batchSize` chunking, `processTimeout`,
   * cooperative `AbortSignal` cancellation, and preserving already-completed chunks on failure).
   */
  async processBatch<R = any>(
    batchId: string,
    handler: (jobs: Job<T>[], signal?: AbortSignal) => Promise<R[]>,
  ): Promise<R[]> {
    await this.queue.ensureReady()
    const batchKey = this.getBatchKey(batchId)
    const now = Date.now()

    const claimed = Number(await scriptLoader.execCommand(
      this.redisClient,
      'batchClaim',
      [batchKey],
      [now.toString()],
    ))

    if (claimed !== 1) {
      const existing = await this.getBatch(batchId)
      if (!existing) {
        throw new Error(`Batch ${batchId} not found`)
      }
      throw new Error(`Batch ${batchId} cannot be processed from status "${existing.status}"`)
    }

    // Hydrate once (getBatch already loads ordered jobs — no duplicate hydration!)
    const batch = await this.getBatch(batchId)
    const jobs = (batch?.jobs ?? []) as Job<T>[]

    // Empty batch completes cleanly instead of staying stuck in 'active'
    if (jobs.length === 0) {
      const finishedAt = Date.now()
      await this.redisClient.send('HSET', [
        batchKey,
        'status',
        'completed',
        'progress',
        '100',
        'finishedAt',
        finishedAt.toString(),
      ])
      this.queue.events.emitBatchCompleted(batchId, [])
      return []
    }

    const chunkSize = batch?.opts?.batchSize && batch.opts.batchSize > 0
      ? Math.floor(batch.opts.batchSize)
      : jobs.length
    const timeoutMs = batch?.opts?.processTimeout && batch.opts.processTimeout > 0
      ? batch.opts.processTimeout
      : undefined

    const controller = new AbortController()
    this.activeControllers.set(batchId, controller)
    let cancelledReason: string | null = null
    const completedJobIds = new Set<string>()

    const runHandler = async (): Promise<R[]> => {
      const allResults: R[] = []
      for (let i = 0; i < jobs.length; i += chunkSize) {
        if (controller.signal.aborted) {
          throw new Error(cancelledReason || `Batch ${batchId} cancelled`)
        }
        const chunk = jobs.slice(i, i + chunkSize)
        const chunkResults = await handler(chunk, controller.signal)
        if (controller.signal.aborted) {
          throw new Error(cancelledReason || `Batch ${batchId} cancelled`)
        }

        const normalizedResults = Array.isArray(chunkResults) ? chunkResults : []
        allResults.push(...normalizedResults)

        // Immediately mark completed jobs in this chunk so partial failures preserve prior successes
        for (let j = 0; j < chunk.length; j++) {
          await chunk[j].moveToCompleted(normalizedResults[j] ?? null).catch(() => {})
          completedJobIds.add(chunk[j].id)
        }

        const progress = Math.min(100, Math.round(((i + chunk.length) / jobs.length) * 100))
        await this.setBatchProgress(batchId, progress)
      }
      return allResults
    }

    let results: R[]
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null

    try {
      const abortPromise = new Promise<never>((_, reject) => {
        const onAbort = () => {
          const reason = controller.signal.reason instanceof Error
            ? controller.signal.reason
            : new Error(typeof controller.signal.reason === 'string' ? controller.signal.reason : (cancelledReason || `Batch ${batchId} cancelled`))
          reject(reason)
        }
        if (controller.signal.aborted) {
          onAbort()
          return
        }
        controller.signal.addEventListener('abort', onAbort, { once: true })
      })

      if (timeoutMs !== undefined) {
        timeoutHandle = setTimeout(() => {
          cancelledReason = `Batch ${batchId} timed out after ${timeoutMs}ms`
          controller.abort(new Error(cancelledReason))
        }, timeoutMs)
        if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref()
      }

      results = await Promise.race([runHandler(), abortPromise])
    }
    catch (rawError) {
      const error = toError(rawError)
      if (!controller.signal.aborted) {
        controller.abort(error)
      }
      const finishedAt = Date.now()
      const currentStatus = await this.redisClient.send('HGET', [batchKey, 'status'])
      const terminalStatus = currentStatus === 'cancelled' ? 'cancelled' : 'failed'

      await this.redisClient.send('HSET', [
        batchKey,
        'status',
        terminalStatus,
        'finishedAt',
        finishedAt.toString(),
        'error',
        error.message,
      ])

      // Only fail jobs that did NOT already complete in an earlier successful chunk
      for (const job of jobs) {
        if (!completedJobIds.has(job.id)) {
          await job.moveToFailed(error).catch(() => {})
        }
      }

      this.queue.events.emitBatchFailed(batchId, [error])
      throw error
    }
    finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      if (this.activeControllers.get(batchId) === controller) {
        this.activeControllers.delete(batchId)
      }
    }

    const finishedAt = Date.now()
    await this.redisClient.send('HSET', [
      batchKey,
      'status',
      'completed',
      'progress',
      '100',
      'finishedAt',
      finishedAt.toString(),
    ])

    this.queue.events.emitBatchCompleted(batchId, results)
    return results
  }

  /**
   * Cancel a waiting or actively processing batch and abort its in-flight `AbortSignal`.
   */
  async cancelBatch(batchId: string, reason = 'Batch cancelled'): Promise<boolean> {
    const batchKey = this.getBatchKey(batchId)
    const status = await this.redisClient.send('HGET', [batchKey, 'status'])
    if (!status || status === 'completed' || status === 'failed' || status === 'cancelled') {
      return false
    }

    await this.redisClient.send('HSET', [
      batchKey,
      'status',
      'cancelled',
      'finishedAt',
      Date.now().toString(),
      'error',
      reason,
    ])

    const controller = this.activeControllers.get(batchId)
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error(reason))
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
