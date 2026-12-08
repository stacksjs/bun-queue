import type { Job } from '../job'
import type { JobContract } from '../job-base'
import { dispatch, dispatchAfter, dispatchChain, dispatchIf, dispatchSync, dispatchUnless } from '../dispatch'
import { getQueueManager } from '../queue-manager'
import { generateId, toError } from '../utils'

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
  name: (name: string) => PendingBatch
  onQueue: (queue: string) => PendingBatch
  onConnection: (connection: string) => PendingBatch
  allowFailures: (allow?: boolean | number) => PendingBatch
  withConcurrency: (concurrency: number) => PendingBatch
  withTimeout: (timeoutMs: number) => PendingBatch
  before: (callback: (batch: BusBatch) => void | Promise<void>) => PendingBatch
  progress: (callback: (batch: BusBatch) => void | Promise<void>) => PendingBatch
  onSuccess: (callback: (batch: BusBatch) => void | Promise<void>) => PendingBatch
  then: (callback: (batch: BusBatch) => void | Promise<void>) => PendingBatch
  catch: (callback: (batch: BusBatch, error: Error) => void | Promise<void>) => PendingBatch
  finally: (callback: (batch: BusBatch) => void | Promise<void>) => PendingBatch
  dispatch: () => Promise<BusBatch>
}

function clonePreservingPrototype<T extends object>(instance: T): T {
  return Object.assign(Object.create(Object.getPrototypeOf(instance)), instance)
}

/**
 * Unified event-driven JobBatch (replaces both legacy `dispatch.ts:JobBatch` and
 * the polling `jobs/bus.ts:JobBatch`). Subscribes to `Queue.events` instead of
 * leaking infinite `setTimeout` polling loops, persists batch state in Redis,
 * and properly tracks completions, failures, and cancellation.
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

  /**
   * Register a completion callback. Note: avoid returning a `PendingBatch` directly
   * from an `async` function without calling `.dispatch()`.
   */
  then(callback: (batch: BusBatch) => void | Promise<void>): PendingBatch {
    this.successCallbacks.push(callback)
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
    const connectionName = this.batchOptions.connection || manager.getDefaultConnection()
    const queueName = this.batchOptions.queue || 'default'
    const queue = manager.connection(connectionName).queue(queueName)
    const batchKey = `${queue.keyPrefix}:batch:${batchId}`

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
        await queue.redisClient.send('HSET', [batchKey, 'status', 'cancelled']).catch(() => {})
        this.cleanupListeners()
      },
      delete: async (): Promise<void> => {
        this.cleanupListeners()
        await queue.redisClient.send('DEL', [batchKey]).catch(() => {})
        await queue.redisClient.send('SREM', [`${queue.keyPrefix}:batches`, batchId]).catch(() => {})
      },
    }

    await queue.ensureReady()
    await queue.redisClient.send('HSET', [
      batchKey,
      'id',
      batchId,
      'name',
      this.batchOptions.name || batchId,
      'status',
      this.jobs.length === 0 ? 'completed' : 'waiting',
      'totalJobs',
      String(this.jobs.length),
      'timestamp',
      String(batchState.createdAt.getTime()),
    ])
    await queue.redisClient.send('SADD', [`${queue.keyPrefix}:batches`, batchId])

    await this.invokeCallbacks(this.beforeCallbacks, batchState)

    // Handle empty batch immediately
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

      await queue.redisClient.send('HSET', [
        batchKey,
        'status',
        finalStatus,
        'finishedAt',
        String(batchState.finishedAt.getTime()),
        'progress',
        '100',
      ]).catch(() => {})

      if (!batchState.hasFailures() || this.batchOptions.allowFailures) {
        await this.invokeCallbacks(this.successCallbacks, batchState)
      }
      await this.invokeCallbacks(this.finallyCallbacks, batchState)
    }

    const onCompleted = (jobId: string): void => {
      if (!trackedJobIds.has(jobId) || finalized) return
      trackedJobIds.delete(jobId)
      batchState.processedJobs += 1
      batchState.pendingJobs = Math.max(0, batchState.pendingJobs - 1)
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

    queue.events.on('jobCompleted', onCompleted)
    queue.events.on('jobFailed', onFailed)
    this.unsubscribers.push(
      () => queue.events.off('jobCompleted', onCompleted),
      () => queue.events.off('jobFailed', onFailed),
    )

    try {
      for (const job of this.jobs) {
        const cloned = clonePreservingPrototype(job) as BatchableJob
        if (this.batchOptions.queue) cloned.queue = this.batchOptions.queue
        if (this.batchOptions.connection) cloned.connection = this.batchOptions.connection
        cloned.batchId = batchId

        const queuedJob = await queue.dispatchJob(cloned)
        trackedJobIds.add(queuedJob.id)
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
