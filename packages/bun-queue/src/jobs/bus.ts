import type { Job } from '../job'
import type { JobContract } from '../job-base'
import { dispatch, dispatchAfter, dispatchChain, dispatchIf, dispatchSync, dispatchUnless } from '../dispatch'
import { serializeJobContract } from '../queue'
import { getQueueManager } from '../queue-manager'
import { generateId, normalizeHash, toError } from '../utils'

export interface BatchableJob extends JobContract {
  batchId?: string
}

export interface BusBatchOptions {
  name?: string
  queue?: string
  connection?: string
  allowFailures?: boolean
  allowedFailures?: number
  concurrency?: number
  timeout?: number
  ttlSeconds?: number
}

export interface BatchResult {
  id: string
  jobs: Job<any>[]
  completed: number
  failed: number
  total: number
}

export interface BusBatch {
  id: string
  name?: string
  total: number
  totalJobs: number
  pendingJobs: number
  processedJobs: number
  failedJobs: number
  failedJobIds: string[]
  options: BusBatchOptions
  createdAt: Date
  cancelledAt?: Date
  finishedAt?: Date
  progress: () => number
  finished: () => boolean
  cancelled: () => boolean
  hasFailures: () => boolean
  cancel: () => Promise<void>
  delete: () => Promise<void>
}

export interface PendingBatch {
  add: (jobs: JobContract | JobContract[]) => PendingBatch
  addMany: (jobs: JobContract[]) => PendingBatch
  name: (name: string) => PendingBatch
  onQueue: (queue: string) => PendingBatch
  onConnection: (connection: string) => PendingBatch
  allowFailures: (allow?: boolean | number) => PendingBatch
  withConcurrency: (concurrency: number) => PendingBatch
  withTimeout: (timeoutMs: number) => PendingBatch
  before: (callback: (batch: BusBatch) => void | Promise<void>) => PendingBatch
  progress: (callback: (batch: BusBatch) => void | Promise<void>) => PendingBatch
  onSuccess: (callback: (batch: BusBatch) => void | Promise<void>) => PendingBatch
  onFailure: (callback: (batch: BusBatch, error: Error) => void | Promise<void>) => PendingBatch
  onFinally: (callback: (batch: BusBatch) => void | Promise<void>) => PendingBatch
  catch: (callback: (batch: BusBatch, error: Error) => void | Promise<void>) => PendingBatch
  finally: (callback: (batch: BusBatch) => void | Promise<void>) => PendingBatch
  dispatch: () => Promise<BusBatch>
}

function clonePreservingPrototype<T extends object>(instance: T): T {
  return Object.assign(Object.create(Object.getPrototypeOf(instance)), instance)
}

function getBusBatchKey(queueKeyPrefix: string, batchId: string): string {
  return `${queueKeyPrefix}:bus-batch:${batchId}`
}

function getBusBatchesSetKey(queueKeyPrefix: string): string {
  return `${queueKeyPrefix}:bus-batches`
}

/**
 * Unified event-driven JobBatch using a dedicated `:bus-batch:` Redis namespace
 * (never colliding with `BatchProcessor`'s `:batch:` schema), atomic Redis counters,
 * race-free pre-dispatch ID tracking, and zero JS Thenable footguns.
 */
export class JobBatch implements PendingBatch {
  private readonly jobs: JobContract[] = []
  private readonly batchOptions: BusBatchOptions = {}
  private readonly beforeCallbacks: Array<(batch: BusBatch) => void | Promise<void>> = []
  private readonly progressCallbacks: Array<(batch: BusBatch) => void | Promise<void>> = []
  private readonly successCallbacks: Array<(batch: BusBatch) => void | Promise<void>> = []
  private readonly catchCallbacks: Array<(batch: BusBatch, error: Error) => void | Promise<void>> = []
  private readonly finallyCallbacks: Array<(batch: BusBatch) => void | Promise<void>> = []
  private readonly unsubscribers: Array<() => void> = []

  constructor(options?: string | BusBatchOptions) {
    if (typeof options === 'string') {
      this.batchOptions.name = options
    }
    else if (options) {
      Object.assign(this.batchOptions, options)
    }
  }

  add(jobs: JobContract | JobContract[]): PendingBatch {
    if (Array.isArray(jobs)) {
      this.jobs.push(...jobs)
    }
    else {
      this.jobs.push(jobs)
    }
    return this
  }

  addMany(jobs: JobContract[]): PendingBatch {
    this.jobs.push(...jobs)
    return this
  }

  name(name: string): PendingBatch {
    this.batchOptions.name = name
    return this
  }

  onQueue(queue: string): PendingBatch {
    this.batchOptions.queue = queue
    return this
  }

  onConnection(connection: string): PendingBatch {
    this.batchOptions.connection = connection
    return this
  }

  allowFailures(allow: boolean | number = true): PendingBatch {
    if (typeof allow === 'number') {
      this.batchOptions.allowFailures = allow > 0
      this.batchOptions.allowedFailures = allow
    }
    else {
      this.batchOptions.allowFailures = allow
    }
    return this
  }

  withConcurrency(concurrency: number): PendingBatch {
    this.batchOptions.concurrency = concurrency
    return this
  }

  withTimeout(timeoutMs: number): PendingBatch {
    this.batchOptions.timeout = timeoutMs
    return this
  }

  before(callback: (batch: BusBatch) => void | Promise<void>): PendingBatch {
    this.beforeCallbacks.push(callback)
    return this
  }

  progress(callback: (batch: BusBatch) => void | Promise<void>): PendingBatch {
    this.progressCallbacks.push(callback)
    return this
  }

  onSuccess(callback: (batch: BusBatch) => void | Promise<void>): PendingBatch {
    this.successCallbacks.push(callback)
    return this
  }

  onFailure(callback: (batch: BusBatch, error: Error) => void | Promise<void>): PendingBatch {
    this.catchCallbacks.push(callback)
    return this
  }

  onFinally(callback: (batch: BusBatch) => void | Promise<void>): PendingBatch {
    this.finallyCallbacks.push(callback)
    return this
  }

  catch(callback: (batch: BusBatch, error: Error) => void | Promise<void>): PendingBatch {
    this.catchCallbacks.push(callback)
    return this
  }

  finally(callback: (batch: BusBatch) => void | Promise<void>): PendingBatch {
    this.finallyCallbacks.push(callback)
    return this
  }

  async dispatch(): Promise<BusBatch> {
    const batchId = `batch_${generateId()}`
    const manager = getQueueManager()
    const defaultConnName = this.batchOptions.connection || manager.getDefaultConnection()
    const defaultQueueName = this.batchOptions.queue || 'default'
    const primaryQueue = manager.connection(defaultConnName).queue(defaultQueueName)
    const batchKey = getBusBatchKey(primaryQueue.keyPrefix, batchId)
    const batchesSetKey = getBusBatchesSetKey(primaryQueue.keyPrefix)
    const ttlSeconds = this.batchOptions.ttlSeconds ?? 7 * 24 * 60 * 60

    const batchState: BusBatch = {
      id: batchId,
      name: this.batchOptions.name,
      total: this.jobs.length,
      totalJobs: this.jobs.length,
      pendingJobs: this.jobs.length,
      processedJobs: 0,
      failedJobs: 0,
      failedJobIds: [],
      options: { ...this.batchOptions },
      createdAt: new Date(),
      progress() {
        return this.totalJobs === 0 ? 100 : Math.round((this.processedJobs / this.totalJobs) * 100)
      },
      finished() {
        return this.finishedAt !== undefined
      },
      cancelled() {
        return this.cancelledAt !== undefined
      },
      hasFailures() {
        return this.failedJobs > 0
      },
      cancel: async (): Promise<void> => {
        if (batchState.cancelledAt) return
        batchState.cancelledAt = new Date()
        await primaryQueue.redisClient.send('HSET', [
          batchKey,
          'status',
          'cancelled',
          'cancelledAt',
          String(batchState.cancelledAt.getTime()),
        ]).catch(() => {})
        this.cleanupListeners()
      },
      delete: async (): Promise<void> => {
        this.cleanupListeners()
        await primaryQueue.redisClient.send('DEL', [batchKey]).catch(() => {})
        await primaryQueue.redisClient.send('SREM', [batchesSetKey, batchId]).catch(() => {})
      },
    }

    await primaryQueue.ensureReady()
    await primaryQueue.redisClient.send('HSET', [
      batchKey,
      'id',
      batchId,
      'name',
      this.batchOptions.name || batchId,
      'status',
      this.jobs.length === 0 ? 'completed' : 'waiting',
      'totalJobs',
      String(this.jobs.length),
      'processedJobs',
      '0',
      'failedJobs',
      '0',
      'timestamp',
      String(batchState.createdAt.getTime()),
    ])
    await primaryQueue.redisClient.send('SADD', [batchesSetKey, batchId])
    if (ttlSeconds > 0) {
      await primaryQueue.redisClient.send('EXPIRE', [batchKey, String(Math.ceil(ttlSeconds))])
    }

    await this.invokeCallbacks(this.beforeCallbacks, batchState)

    if (this.jobs.length === 0) {
      batchState.finishedAt = new Date()
      await this.invokeCallbacks(this.successCallbacks, batchState)
      await this.invokeCallbacks(this.finallyCallbacks, batchState)
      return batchState
    }

    const trackedJobIds = new Set<string>()
    let finalized = false

    const finalizeBatch = async (): Promise<void> => {
      if (finalized) return
      finalized = true
      batchState.finishedAt = new Date()
      this.cleanupListeners()

      const finalStatus = batchState.cancelled()
        ? 'cancelled'
        : batchState.hasFailures() && !this.batchOptions.allowFailures
          ? 'failed'
          : 'completed'

      await primaryQueue.redisClient.send('HSET', [
        batchKey,
        'status',
        finalStatus,
        'finishedAt',
        String(batchState.finishedAt.getTime()),
        'progress',
        '100',
      ]).catch(() => {})

      // Never invoke successCallbacks if batch was cancelled (e.g. exceeded allowedFailures)
      if (!batchState.cancelled() && (!batchState.hasFailures() || Boolean(this.batchOptions.allowFailures))) {
        await this.invokeCallbacks(this.successCallbacks, batchState)
      }
      await this.invokeCallbacks(this.finallyCallbacks, batchState)
    }

    const onCompleted = (jobId: string): void => {
      if (!trackedJobIds.has(jobId) || finalized) return
      trackedJobIds.delete(jobId)
      batchState.processedJobs += 1
      batchState.pendingJobs = Math.max(0, batchState.pendingJobs - 1)
      void primaryQueue.redisClient.send('HINCRBY', [batchKey, 'processedJobs', '1']).catch(() => {})
      void this.invokeCallbacks(this.progressCallbacks, batchState)
      if (batchState.pendingJobs === 0) {
        void finalizeBatch()
      }
    }

    const onFailed = (jobId: string, error: Error): void => {
      if (!trackedJobIds.has(jobId) || finalized) return
      trackedJobIds.delete(jobId)
      batchState.failedJobs += 1
      batchState.failedJobIds.push(jobId)
      batchState.processedJobs += 1
      batchState.pendingJobs = Math.max(0, batchState.pendingJobs - 1)
      void primaryQueue.redisClient.send('HINCRBY', [batchKey, 'processedJobs', '1']).catch(() => {})
      void primaryQueue.redisClient.send('HINCRBY', [batchKey, 'failedJobs', '1']).catch(() => {})

      void this.invokeCatchCallbacks(batchState, error)

      const maxAllowed = this.batchOptions.allowedFailures
      const exceededFailures = !this.batchOptions.allowFailures
        || (maxAllowed !== undefined && batchState.failedJobs > maxAllowed)

      if (exceededFailures) {
        void batchState.cancel().then(() => finalizeBatch())
      }
      else if (batchState.pendingJobs === 0) {
        void finalizeBatch()
      }
    }

    // Track subscriptions per unique target queue (respecting individual job custom queues)
    const subscribedQueues = new Set<string>()
    const ensureSubscribed = (targetQueue: typeof primaryQueue) => {
      const key = targetQueue.keyPrefix
      if (subscribedQueues.has(key)) return
      subscribedQueues.add(key)
      targetQueue.events.on('jobCompleted', onCompleted)
      targetQueue.events.on('jobFailed', onFailed)
      this.unsubscribers.push(
        () => targetQueue.events.off('jobCompleted', onCompleted),
        () => targetQueue.events.off('jobFailed', onFailed),
      )
    }

    try {
      for (const job of this.jobs) {
        const cloned = clonePreservingPrototype(job) as BatchableJob
        const targetConnName = this.batchOptions.connection || cloned.connection || defaultConnName
        const targetQueueName = this.batchOptions.queue || cloned.queue || defaultQueueName
        cloned.connection = targetConnName
        cloned.queue = targetQueueName
        cloned.batchId = batchId

        const targetQueue = manager.connection(targetConnName).queue(targetQueueName)
        await targetQueue.ensureReady()
        ensureSubscribed(targetQueue)

        // Pre-allocate jobId & register BEFORE enqueue so ultra-fast workers never beat `trackedJobIds.add()`
        const preJobId = cloned.uniqueId?.() || generateId()
        trackedJobIds.add(preJobId)

        const serialized = serializeJobContract(cloned, [], { batchId })
        await targetQueue.add(serialized, {
          delay: cloned.delay,
          attempts: cloned.tries,
          timeout: cloned.timeout ?? this.batchOptions.timeout,
          backoff: cloned.backoff,
          jobId: preJobId,
          removeOnComplete: false,
          removeOnFail: false,
        })
      }
    }
    catch (rawError) {
      const error = toError(rawError)
      this.cleanupListeners()
      await this.invokeCatchCallbacks(batchState, error)
      await this.invokeCallbacks(this.finallyCallbacks, batchState)
      throw error
    }

    return batchState
  }

  private cleanupListeners(): void {
    for (const unsub of this.unsubscribers.splice(0)) {
      unsub()
    }
  }

  private async invokeCallbacks(
    callbacks: Array<(batch: BusBatch) => void | Promise<void>>,
    batchState: BusBatch,
  ): Promise<void> {
    for (const cb of callbacks) {
      try {
        await cb(batchState)
      }
      catch {
        // Isolate user callback errors
      }
    }
  }

  private async invokeCatchCallbacks(batchState: BusBatch, error: Error): Promise<void> {
    for (const cb of this.catchCallbacks) {
      try {
        await cb(batchState, error)
      }
      catch {
        // Isolate user callback errors
      }
    }
  }
}

export function batch(options?: string | BusBatchOptions): PendingBatch {
  return new JobBatch(options)
}

export class Bus {
  static batch(options?: string | BusBatchOptions): PendingBatch {
    return new JobBatch(options)
  }

  /**
   * Look up a Bus batch record from Redis by ID (works across processes).
   */
  static async findBatch(batchId: string, queueName = 'default', connectionName?: string): Promise<BusBatch | null> {
    const manager = getQueueManager()
    const queue = manager.connection(connectionName).queue(queueName)
    await queue.ensureReady()
    const batchKey = getBusBatchKey(queue.keyPrefix, batchId)
    const raw = await queue.redisClient.send('HGETALL', [batchKey])
    const data = normalizeHash(raw)
    if (!data) return null

    const totalJobs = Number.parseInt(data.totalJobs || '0', 10) || 0
    const processedJobs = Number.parseInt(data.processedJobs || '0', 10) || 0
    const failedJobs = Number.parseInt(data.failedJobs || '0', 10) || 0
    const createdMs = Number.parseInt(data.timestamp || '0', 10) || Date.now()
    const finishedMs = data.finishedAt ? Number.parseInt(data.finishedAt, 10) : undefined
    const cancelledMs = data.cancelledAt ? Number.parseInt(data.cancelledAt, 10) : undefined

    const found: BusBatch = {
      id: batchId,
      name: data.name || undefined,
      total: totalJobs,
      totalJobs,
      pendingJobs: Math.max(0, totalJobs - processedJobs),
      processedJobs,
      failedJobs,
      failedJobIds: [],
      options: { name: data.name || undefined, queue: queueName, connection: connectionName },
      createdAt: new Date(createdMs),
      cancelledAt: cancelledMs ? new Date(cancelledMs) : (data.status === 'cancelled' ? new Date() : undefined),
      finishedAt: finishedMs ? new Date(finishedMs) : undefined,
      progress() {
        return this.totalJobs === 0 ? 100 : Math.round((this.processedJobs / this.totalJobs) * 100)
      },
      finished() {
        return this.finishedAt !== undefined
      },
      cancelled() {
        return this.cancelledAt !== undefined
      },
      hasFailures() {
        return this.failedJobs > 0
      },
      cancel: async () => {
        const now = Date.now()
        found.cancelledAt = new Date(now)
        await queue.redisClient.send('HSET', [batchKey, 'status', 'cancelled', 'cancelledAt', String(now)])
      },
      delete: async () => {
        await queue.redisClient.send('DEL', [batchKey])
        await queue.redisClient.send('SREM', [getBusBatchesSetKey(queue.keyPrefix), batchId])
      },
    }
    return found
  }

  /**
   * Cancel a Bus batch by ID across processes.
   */
  static async cancelBatch(batchId: string, queueName = 'default', connectionName?: string): Promise<boolean> {
    const found = await Bus.findBatch(batchId, queueName, connectionName)
    if (!found) return false
    await found.cancel()
    return true
  }

  static async dispatch(job: JobContract, ...args: any[]): Promise<Job<any>> {
    return dispatch(job, ...args)
  }

  static async dispatchSync(job: JobContract, ...args: any[]): Promise<any> {
    return dispatchSync(job, ...args)
  }

  static async dispatchIf(condition: boolean, job: JobContract, ...args: any[]): Promise<Job<any> | null> {
    return dispatchIf(condition, job, ...args)
  }

  static async dispatchUnless(condition: boolean, job: JobContract, ...args: any[]): Promise<Job<any> | null> {
    return dispatchUnless(condition, job, ...args)
  }

  static async dispatchAfter(delay: number, job: JobContract, ...args: any[]): Promise<Job<any>> {
    return dispatchAfter(delay, job, ...args)
  }

  static async chain(jobs: JobContract[]): Promise<Job<any>[]> {
    return dispatchChain(jobs)
  }
}
