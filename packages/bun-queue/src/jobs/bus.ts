import type { RedisClient } from 'bun'
import type { Job } from '../job'
import type { JobContract } from '../job-base'
import { scriptLoader } from '../commands'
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

interface PendingBatchJobSpec {
  connection: string
  queue: string
  data: Record<string, any>
  opts: Record<string, any>
}

export interface BusBatchOutcomeResult {
  recorded: boolean
  processedJobs: number
  failedJobs: number
  totalJobs: number
  status: string
  finishedAt?: number
}

/**
 * Atomically record a Bus.batch job outcome in Redis (safe across multiple worker processes)
 * and dispatch the next concurrency-gated job if `withConcurrency(n)` is active.
 */
export async function recordBusBatchJobOutcome(
  redisClient: RedisClient,
  batchKey: string,
  jobId: string,
  failed: boolean,
): Promise<BusBatchOutcomeResult | null> {
  const res = await scriptLoader.execCommand(
    redisClient,
    'busBatchRecordOutcome',
    [
      batchKey,
      `${batchKey}:failed`,
      `${batchKey}:pending-queue`,
      `${batchKey}:recorded`,
    ],
    [jobId, failed ? '1' : '0', String(Date.now())],
  ) as any[]

  if (!Array.isArray(res) || Number(res[0]) !== 1) {
    return null
  }

  const processedJobs = Number(res[1]) || 0
  const failedJobs = Number(res[2]) || 0
  const totalJobs = Number(res[3]) || 0
  const status = String(res[4] || 'active')
  const finishedAtRaw = res[5] ? Number(res[5]) : undefined
  const nextSpecRaw = typeof res[6] === 'string' ? res[6] : ''

  if (nextSpecRaw) {
    try {
      const spec = JSON.parse(nextSpecRaw) as PendingBatchJobSpec
      const manager = getQueueManager()
      const targetQueue = manager.connection(spec.connection).queue(spec.queue)
      await targetQueue.ensureReady()
      await targetQueue.add(spec.data, spec.opts)
    }
    catch {
      // Isolate next-wave dispatch errors so outcome recording still settles cleanly
    }
  }

  return {
    recorded: true,
    processedJobs,
    failedJobs,
    totalJobs,
    status,
    finishedAt: Number.isFinite(finishedAtRaw) ? finishedAtRaw : undefined,
  }
}

/**
 * Unified event-driven JobBatch using a dedicated `:bus-batch:` Redis namespace
 * (never colliding with `BatchProcessor`'s `:batch:` schema), cross-process atomic
 * Lua outcome recording, real `withConcurrency(n)` sliding window, and zero JS Thenable footguns.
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
    if (this.dispatched) {
      throw new Error('Batch has already been dispatched')
    }
    this.dispatched = true

    const batchId = `batch_${generateId()}`
    const manager = getQueueManager()
    const defaultConnName = this.batchOptions.connection || manager.getDefaultConnection()
    const defaultQueueName = this.batchOptions.queue || 'default'
    const primaryQueue = manager.connection(defaultConnName).queue(defaultQueueName)
    const batchKey = getBusBatchKey(primaryQueue.keyPrefix, batchId)
    const batchesSetKey = getBusBatchesSetKey(primaryQueue.keyPrefix)
    const failedSetKey = `${batchKey}:failed`
    const pendingQueueKey = `${batchKey}:pending-queue`
    const recordedSetKey = `${batchKey}:recorded`
    const ttlSeconds = this.batchOptions.ttlSeconds ?? 7 * 24 * 60 * 60

    // Deduplicate identical uniqueIds within the same batch so totalJobs matches dispatched jobs
    const specs: Array<{ spec: PendingBatchJobSpec, targetQueue: typeof primaryQueue }> = []
    const seenJobIds = new Set<string>()
    for (const job of this.jobs) {
      const cloned = clonePreservingPrototype(job) as BatchableJob
      const targetConnName = this.batchOptions.connection || cloned.connection || defaultConnName
      const targetQueueName = this.batchOptions.queue || cloned.queue || defaultQueueName
      cloned.connection = targetConnName
      cloned.queue = targetQueueName
      cloned.batchId = batchId

      const preJobId = cloned.uniqueId?.() || generateId()
      if (seenJobIds.has(preJobId)) continue
      seenJobIds.add(preJobId)

      const targetQueue = manager.connection(targetConnName).queue(targetQueueName)
      const serialized = serializeJobContract(cloned, [], { batchId, batchKey })
      specs.push({
        targetQueue,
        spec: {
          connection: targetConnName,
          queue: targetQueueName,
          data: serialized,
          opts: {
            delay: cloned.delay,
            attempts: cloned.tries,
            timeout: cloned.timeout ?? this.batchOptions.timeout,
            backoff: cloned.backoff,
            jobId: preJobId,
            removeOnComplete: false,
            removeOnFail: false,
          },
        },
      })
    }

    const totalJobs = specs.length

    const batchState: BusBatch = {
      id: batchId,
      name: this.batchOptions.name,
      total: totalJobs,
      totalJobs,
      pendingJobs: totalJobs,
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
        await primaryQueue.redisClient.send('DEL', [pendingQueueKey]).catch(() => {})
        this.cleanupListeners()
      },
      delete: async (): Promise<void> => {
        this.cleanupListeners()
        await primaryQueue.redisClient.send('DEL', [batchKey, failedSetKey, pendingQueueKey, recordedSetKey]).catch(() => {})
        await primaryQueue.redisClient.send('SREM', [batchesSetKey, batchId]).catch(() => {})
      },
    }

    await primaryQueue.ensureReady()
    const hashFields: string[] = [
      'id',
      batchId,
      'name',
      this.batchOptions.name || batchId,
      'status',
      totalJobs === 0 ? 'completed' : 'waiting',
      'totalJobs',
      String(totalJobs),
      'processedJobs',
      '0',
      'failedJobs',
      '0',
      'allowFailures',
      this.batchOptions.allowFailures ? '1' : '0',
      'options',
      JSON.stringify(this.batchOptions),
      'timestamp',
      String(batchState.createdAt.getTime()),
    ]
    if (this.batchOptions.allowedFailures !== undefined) {
      hashFields.push('allowedFailures', String(this.batchOptions.allowedFailures))
    }
    if (this.batchOptions.concurrency !== undefined) {
      hashFields.push('concurrency', String(this.batchOptions.concurrency))
    }

    await primaryQueue.redisClient.send('HSET', [batchKey, ...hashFields])
    await primaryQueue.redisClient.send('SADD', [batchesSetKey, batchId])
    if (ttlSeconds > 0) {
      await primaryQueue.redisClient.send('EXPIRE', [batchKey, String(Math.ceil(ttlSeconds))])
    }

    await this.invokeCallbacks(this.beforeCallbacks, batchState)

    if (totalJobs === 0) {
      batchState.finishedAt = new Date()
      await this.invokeCallbacks(this.successCallbacks, batchState)
      await this.invokeCallbacks(this.finallyCallbacks, batchState)
      return batchState
    }

    const trackedJobIds = new Set<string>(specs.map(s => String(s.spec.opts.jobId)))
    let finalized = false

    const finalizeBatch = async (): Promise<void> => {
      if (finalized) return
      finalized = true
      if (!batchState.finishedAt) {
        batchState.finishedAt = new Date()
      }
      this.cleanupListeners()

      // Never invoke successCallbacks if batch was cancelled (e.g. exceeded allowedFailures)
      if (!batchState.cancelled() && (!batchState.hasFailures() || Boolean(this.batchOptions.allowFailures))) {
        await this.invokeCallbacks(this.successCallbacks, batchState)
      }
      await this.invokeCallbacks(this.finallyCallbacks, batchState)
    }

    const handleJobOutcome = async (jobId: string, failed: boolean, error?: Error): Promise<void> => {
      if (!trackedJobIds.has(jobId) || finalized) return
      trackedJobIds.delete(jobId)

      // Idempotent atomic Redis recording (safe if Queue.onJobCompleted/Failed also invokes it)
      await recordBusBatchJobOutcome(primaryQueue.redisClient, batchKey, jobId, failed).catch(() => {})

      batchState.processedJobs += 1
      batchState.pendingJobs = Math.max(0, batchState.pendingJobs - 1)

      if (failed) {
        batchState.failedJobs += 1
        batchState.failedJobIds.push(jobId)
        if (error) {
          await this.invokeCatchCallbacks(batchState, error)
        }
        const maxAllowed = this.batchOptions.allowedFailures
        const exceededFailures = !this.batchOptions.allowFailures
          || (maxAllowed !== undefined && batchState.failedJobs > maxAllowed)

        if (exceededFailures) {
          await batchState.cancel()
          await finalizeBatch()
          return
        }
      }
      else {
        await this.invokeCallbacks(this.progressCallbacks, batchState)
      }

      if (batchState.pendingJobs === 0) {
        await finalizeBatch()
      }
    }

    const onCompleted = (jobId: string): void => {
      void handleJobOutcome(jobId, false)
    }

    const onFailed = (jobId: string, error: Error): void => {
      void handleJobOutcome(jobId, true, error)
    }

    const onRemoved = (jobId: string): void => {
      if (!trackedJobIds.has(jobId) || finalized) return
      void handleJobOutcome(jobId, true, new Error(`Job ${jobId} was removed`))
    }

    // Track subscriptions per unique target queue (respecting individual job custom queues)
    const subscribedQueues = new Set<string>()
    const ensureSubscribed = (targetQueue: typeof primaryQueue) => {
      const key = targetQueue.keyPrefix
      if (subscribedQueues.has(key)) return
      subscribedQueues.add(key)
      targetQueue.events.on('jobCompleted', onCompleted)
      targetQueue.events.on('jobFailed', onFailed)
      targetQueue.events.on('jobRemoved', onRemoved)
      this.unsubscribers.push(
        () => targetQueue.events.off('jobCompleted', onCompleted),
        () => targetQueue.events.off('jobFailed', onFailed),
        () => targetQueue.events.off('jobRemoved', onRemoved),
      )
    }

    const rawConcurrency = this.batchOptions.concurrency
    const concurrencyCap = typeof rawConcurrency === 'number' && Number.isFinite(rawConcurrency) && rawConcurrency > 0
      ? Math.floor(rawConcurrency)
      : totalJobs

    const initialWave = specs.slice(0, concurrencyCap)
    const queuedWave = specs.slice(concurrencyCap)

    try {
      // Ensure target queues are ready and subscribed BEFORE pushing overflow or enqueuing wave 1
      for (const item of specs) {
        await item.targetQueue.ensureReady()
        ensureSubscribed(item.targetQueue)
      }

      if (queuedWave.length > 0) {
        await primaryQueue.redisClient.send('RPUSH', [
          pendingQueueKey,
          ...queuedWave.map(item => JSON.stringify(item.spec)),
        ])
        if (ttlSeconds > 0) {
          await primaryQueue.redisClient.send('EXPIRE', [pendingQueueKey, String(Math.ceil(ttlSeconds))])
        }
      }

      for (const item of initialWave) {
        await item.targetQueue.add(item.spec.data, item.spec.opts)
      }

      if (ttlSeconds > 0) {
        await primaryQueue.redisClient.send('EXPIRE', [recordedSetKey, String(Math.ceil(ttlSeconds))]).catch(() => {})
        await primaryQueue.redisClient.send('EXPIRE', [failedSetKey, String(Math.ceil(ttlSeconds))]).catch(() => {})
      }
    }
    catch (rawError) {
      const error = toError(rawError)
      this.cleanupListeners()
      await primaryQueue.redisClient.send('DEL', [pendingQueueKey]).catch(() => {})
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
    const [raw, failedIdsRaw] = await Promise.all([
      queue.redisClient.send('HGETALL', [batchKey]),
      queue.redisClient.send('SMEMBERS', [`${batchKey}:failed`]),
    ])
    const data = normalizeHash(raw)
    if (!data) return null

    const totalJobs = Number.parseInt(data.totalJobs || '0', 10) || 0
    const processedJobs = Number.parseInt(data.processedJobs || '0', 10) || 0
    const failedJobs = Number.parseInt(data.failedJobs || '0', 10) || 0
    const createdMs = Number.parseInt(data.timestamp || '0', 10) || Date.now()
    const finishedMs = data.finishedAt ? Number.parseInt(data.finishedAt, 10) : undefined
    const cancelledMs = data.cancelledAt ? Number.parseInt(data.cancelledAt, 10) : undefined
    const failedJobIds = Array.isArray(failedIdsRaw) ? failedIdsRaw.map(String) : []

    let parsedOptions: BusBatchOptions = { name: data.name || undefined, queue: queueName, connection: connectionName }
    if (data.options) {
      try {
        parsedOptions = { ...parsedOptions, ...JSON.parse(data.options) }
      }
      catch {
        // ignore malformed persisted options
      }
    }

    const found: BusBatch = {
      id: batchId,
      name: data.name || undefined,
      total: totalJobs,
      totalJobs,
      pendingJobs: Math.max(0, totalJobs - processedJobs),
      processedJobs,
      failedJobs,
      failedJobIds,
      options: parsedOptions,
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
        await queue.redisClient.send('DEL', [`${batchKey}:pending-queue`]).catch(() => {})
      },
      delete: async () => {
        await queue.redisClient.send('DEL', [
          batchKey,
          `${batchKey}:failed`,
          `${batchKey}:pending-queue`,
          `${batchKey}:recorded`,
        ])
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
