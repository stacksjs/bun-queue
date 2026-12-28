import type { Job } from '../job'
import type { JobContract } from '../job-base'
import type { Queue } from '../queue'
import type { BatchJobSpec } from './batch-store'
import { dispatch, dispatchAfter, dispatchChain, dispatchIf, dispatchSync, dispatchUnless } from '../dispatch'
import { createLogger } from '../logger'
import { serializeJobContract } from '../queue'
import { getQueueManager } from '../queue-manager'
import { generateId, toError } from '../utils'
import { addDueBatchJobs, batchKeyOf, BatchRecord, createBatchRecord, findBusBatch } from './batch-store'

const logger = createLogger('bus-batch')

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
  /** The jobs of the batch in order, except for those that are held back or were removed. */
  getJobs: (start?: number, end?: number) => Promise<Job<any>[]>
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
  before: (callback: BatchCallback) => PendingBatch
  progress: (callback: BatchCallback) => PendingBatch
  onSuccess: (callback: BatchCallback) => PendingBatch
  onFailure: (callback: BatchErrorCallback) => PendingBatch
  onFinally: (callback: BatchCallback) => PendingBatch
  catch: (callback: BatchErrorCallback) => PendingBatch
  finally: (callback: BatchCallback) => PendingBatch
  dispatch: () => Promise<BusBatch>
}

function clonePreservingPrototype<T extends object>(instance: T): T {
  return Object.assign(Object.create(Object.getPrototypeOf(instance)), instance)
}

type BatchCallback = (batch: BusBatch) => void | Promise<void>
type BatchErrorCallback = (batch: BusBatch, error: Error) => void | Promise<void>

/** How often a dispatched batch looks for jobs that finished in other processes (ms). */
const WATCH_INTERVAL = 1000

/**
 * A group of jobs that is followed as a whole. The jobs can run in any process. The callbacks run
 * in the one that dispatched the batch, for as long as that does; to look after a batch from
 * elsewhere, use `Bus.findBatch()`.
 */
export class JobBatch implements PendingBatch {
  private readonly jobs: JobContract[] = []
  private readonly batchOptions: BusBatchOptions = {}
  private readonly beforeCallbacks: BatchCallback[] = []
  private readonly progressCallbacks: BatchCallback[] = []
  private readonly successCallbacks: BatchCallback[] = []
  private readonly catchCallbacks: BatchErrorCallback[] = []
  private readonly finallyCallbacks: BatchCallback[] = []
  private dispatched = false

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

  before(callback: BatchCallback): PendingBatch {
    this.beforeCallbacks.push(callback)
    return this
  }

  progress(callback: BatchCallback): PendingBatch {
    this.progressCallbacks.push(callback)
    return this
  }

  onSuccess(callback: BatchCallback): PendingBatch {
    this.successCallbacks.push(callback)
    return this
  }

  onFailure(callback: BatchErrorCallback): PendingBatch {
    this.catchCallbacks.push(callback)
    return this
  }

  onFinally(callback: BatchCallback): PendingBatch {
    this.finallyCallbacks.push(callback)
    return this
  }

  catch(callback: BatchErrorCallback): PendingBatch {
    this.catchCallbacks.push(callback)
    return this
  }

  finally(callback: BatchCallback): PendingBatch {
    this.finallyCallbacks.push(callback)
    return this
  }

  async dispatch(): Promise<BusBatch> {
    if (this.dispatched) {
      throw new Error('Batch has already been dispatched')
    }
    this.dispatched = true

    const batchId = `batch_${generateId()}`
    const manager = getQueueManager()
    const connection = this.batchOptions.connection || manager.getDefaultConnection()
    const home = manager.connection(connection).queue(this.batchOptions.queue || 'default')
    const membership = {
      batchId,
      batchKey: batchKeyOf(home.keyPrefix, batchId),
      batchHome: { connection, queue: home.name },
    }

    const specs: BatchJobSpec[] = []
    const seen = new Set<string>()
    for (const job of this.jobs) {
      const cloned = clonePreservingPrototype(job) as BatchableJob
      cloned.connection = this.batchOptions.connection || cloned.connection || connection
      cloned.queue = this.batchOptions.queue || cloned.queue || 'default'
      cloned.batchId = batchId

      // Unique within the batch only: it waits for this very job, not for an earlier one of that id
      const uniqueId = cloned.uniqueId?.()
      if (uniqueId && seen.has(uniqueId)) continue
      if (uniqueId) seen.add(uniqueId)

      specs.push({
        connection: cloned.connection,
        queue: cloned.queue,
        data: serializeJobContract(cloned, [], membership),
        opts: {
          delay: cloned.delay,
          attempts: cloned.tries,
          timeout: cloned.timeout ?? this.batchOptions.timeout,
          backoff: cloned.backoff,
          jobId: generateId(),
          removeOnComplete: false,
          removeOnFail: false,
        },
      })
    }

    const { concurrency } = this.batchOptions
    const first = concurrency !== undefined && Number.isFinite(concurrency) && concurrency > 0
      ? specs.slice(0, Math.max(1, Math.floor(concurrency)))
      : specs

    await home.ensureReady()
    await createBatchRecord(home, batchId, specs, first.length, this.batchOptions, new Date())
    const record = new BatchRecord(home, batchId)
    await record.refresh()
    await this.invoke(this.beforeCallbacks, record)

    if (record.finished()) {
      await this.finalize(record)
      return record
    }

    const queueOf = (spec: BatchJobSpec): Queue<any> => manager.connection(spec.connection).queue(spec.queue)
    const watcher = this.watch(home, record, specs, queueOf)
    try {
      for (const spec of first) {
        await queueOf(spec).add(spec.data, spec.opts)
      }
    }
    catch (rawError) {
      const error = toError(rawError)
      watcher.stop()
      await record.cancel()
      await this.invoke(this.catchCallbacks, record, error)
      await this.invoke(this.finallyCallbacks, record)
      throw error
    }
    return record
  }

  /**
   * Keep `record` up to date and run the callbacks: right after a job finished in this process,
   * and at intervals for those that finish in others.
   */
  private watch(home: Queue<any>, record: BatchRecord, specs: BatchJobSpec[], queueOf: (spec: BatchJobSpec) => Queue<any>): { stop: () => void } {
    const ids = new Set(specs.map(spec => spec.opts.jobId!))
    const specOf = new Map(specs.map(spec => [spec.opts.jobId!, spec]))
    const errors = new Map<string, Error>()
    const cleanups: Array<() => void> = []
    let running: Promise<void> | undefined
    let again = false

    const stop = (): void => {
      for (const cleanup of cleanups.splice(0)) cleanup()
    }

    const update = async (): Promise<void> => {
      if (home.isClosed()) {
        stop()
        return
      }
      if (!await record.refresh()) {
        // Deleted or expired
        stop()
        return
      }
      const failed = new Set(record.failedJobIds)
      for (const id of await record.getRecordedJobIds()) {
        if (!ids.delete(id)) continue
        if (failed.has(id)) await this.invoke(this.catchCallbacks, record, errors.get(id) ?? await findError(queueOf(specOf.get(id)!), id))
        else await this.invoke(this.progressCallbacks, record)
      }
      if (record.finished()) {
        stop()
        await this.finalize(record)
      }
    }

    const wake = (): void => {
      if (running) {
        again = true
        return
      }
      running = update()
        .catch(err => logger.error(`Could not read batch ${record.id}: ${toError(err).message}`))
        .finally(() => {
          running = undefined
          if (again && cleanups.length > 0) {
            again = false
            wake()
          }
        })
    }

    for (const queue of new Set(specs.map(queueOf))) {
      const onDone = (id: string): void => {
        if (ids.has(id)) wake()
      }
      const onFailed = (id: string, error: Error): void => {
        if (ids.has(id)) errors.set(id, error)
        onDone(id)
      }
      queue.events.on('jobCompleted', onDone).on('jobFailed', onFailed).on('jobRemoved', onDone)
      cleanups.push(() => queue.events.off('jobCompleted', onDone).off('jobFailed', onFailed).off('jobRemoved', onDone))
    }

    const timer = setInterval(() => {
      wake()
      addDueBatchJobs(home).catch(err => logger.warn(`Could not add jobs of batch ${record.id}: ${toError(err).message}`))
    }, WATCH_INTERVAL)
    timer.unref()
    cleanups.push(() => clearInterval(timer))
    return { stop }
  }

  private async finalize(record: BatchRecord): Promise<void> {
    if (record.status === 'completed') await this.invoke(this.successCallbacks, record)
    await this.invoke(this.finallyCallbacks, record)
  }

  private async invoke<A extends unknown[]>(callbacks: Array<(batch: BusBatch, ...args: A) => void | Promise<void>>, record: BatchRecord, ...args: A): Promise<void> {
    for (const callback of callbacks) {
      try {
        await callback(record, ...args)
      }
      catch (err) {
        logger.error(`Error in a callback of batch ${record.id}: ${toError(err).message}`)
      }
    }
  }
}

/** Why a job of a batch failed in another process. */
async function findError(queue: Queue<any>, id: string): Promise<Error> {
  const job = await queue.getJob(id)
  return new Error(job ? job.failedReason ?? 'unknown error' : `Job ${id} was removed`)
}

function newBatch(options?: string | BusBatchOptions | JobContract[]): PendingBatch {
  return Array.isArray(options) ? new JobBatch().add(options) : new JobBatch(options)
}

/** Start a batch, from its name, its options or its jobs. */
export function batch(options?: string | BusBatchOptions | JobContract[]): PendingBatch {
  return newBatch(options)
}

export class Bus {
  /** Start a batch, from its name, its options or its jobs. */
  static batch(options?: string | BusBatchOptions | JobContract[]): PendingBatch {
    return newBatch(options)
  }

  /**
   * Look up a Bus batch record from Redis by ID (works across processes).
   */
  static async findBatch(batchId: string, queueName = 'default', connectionName?: string): Promise<BusBatch | null> {
    return findBusBatch(getQueueManager().connection(connectionName).queue(queueName), batchId)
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
