import type { Queue } from './queue'
import type { JobOptions } from './types'
import { scriptLoader } from './commands'
import { normalizeHash, parseJob, toError } from './utils'

function encodeRemoveMode(option: boolean | number | undefined): string {
  if (option === true) return '1'
  if (typeof option === 'number' && Number.isFinite(option) && option >= 0) {
    return `cap:${Math.floor(option)}`
  }
  return '0'
}

function safeJsonStringify(value: unknown, fallback = 'null'): string {
  try {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? fallback : serialized
  }
  catch {
    return fallback
  }
}

export class Job<T = any> {
  queue: Queue<T>
  id: string
  data: T
  name: string
  opts: JobOptions
  progress: number
  delay: number
  timestamp: number
  attemptsMade: number
  stalledCount: number
  stacktrace: string[]
  returnvalue: any
  finishedOn?: number
  processedOn?: number
  heartbeatAt?: number
  failedReason?: string
  dependencies?: string[]
  /** Internal active lease token owned by the currently executing worker attempt. */
  leaseToken?: string

  constructor(queue: Queue<T>, jobId: string) {
    this.queue = queue
    this.id = jobId
    this.data = {} as T
    this.name = ''
    this.opts = {}
    this.progress = 0
    this.delay = 0
    this.timestamp = 0
    this.attemptsMade = 0
    this.stalledCount = 0
    this.stacktrace = []
    this.returnvalue = null
    this.dependencies = []
  }

  /**
   * Populate job fields directly from an already-fetched Redis hash.
   */
  hydrateFromHash(rawHash: Record<string, string>): boolean {
    const parsed = parseJob(rawHash)
    if (!parsed) return false

    this.data = parsed.data
    this.name = parsed.name
    this.opts = parsed.opts
    this.progress = parsed.progress
    this.delay = parsed.delay
    this.timestamp = parsed.timestamp
    this.attemptsMade = parsed.attemptsMade
    this.stalledCount = parsed.stalledCount
    this.stacktrace = parsed.stacktrace
    this.returnvalue = parsed.returnvalue
    this.finishedOn = parsed.finishedOn
    this.processedOn = parsed.processedOn
    this.heartbeatAt = parsed.heartbeatAt
    this.failedReason = parsed.failedReason
    this.dependencies = parsed.dependencies
    return true
  }

  /**
   * Refresh job data from Redis.
   */
  async refresh(): Promise<void> {
    const jobKey = this.queue.getJobKey(this.id)
    const raw = await this.queue.redisClient.send('HGETALL', [jobKey])
    const jobObj = normalizeHash(raw)

    if (!jobObj || !this.hydrateFromHash(jobObj)) {
      throw new Error(`Job ${this.id} not found`)
    }
  }

  /**
   * Prove the job's worker alive so the stalled-job checker leaves it running.
   * Returns false when the job is no longer active or its lease was taken over.
   */
  async heartbeat(leaseToken?: string): Promise<boolean> {
    const now = Date.now()
    const token = leaseToken ?? this.leaseToken ?? ''
    const renewed = await scriptLoader.execCommand(
      this.queue.redisClient,
      'heartbeat',
      [
        this.queue.getKey('active'),
        this.queue.getKey('active-leases'),
        this.queue.getJobKey(this.id),
      ],
      [this.id, now.toString(), token],
    )
    if (Number(renewed) !== 1)
      return false
    this.heartbeatAt = now
    return true
  }

  /**
   * Update job progress (0–100).
   */
  async updateProgress(progress: number): Promise<void> {
    if (!Number.isFinite(progress) || progress < 0 || progress > 100) {
      throw new Error('Progress must be a finite number between 0 and 100')
    }

    const jobKey = this.queue.getJobKey(this.id)
    await this.queue.redisClient.send('HSET', [jobKey, 'progress', progress.toString()])
    this.progress = progress

    if (this.queue.events) {
      this.queue.events.emitJobProgress(this.id, progress)
    }
  }

  /**
   * Atomically move job to completed (honoring `removeOnComplete` and lease fencing).
   */
  async moveToCompleted(returnvalue: any = null, leaseToken?: string): Promise<boolean> {
    const jobKey = this.queue.getJobKey(this.id)
    const now = Date.now()
    const token = leaseToken ?? this.leaseToken ?? ''
    const removeMode = encodeRemoveMode(this.opts.removeOnComplete)
    const serializedReturn = safeJsonStringify(returnvalue, 'null')

    const moved = await scriptLoader.execCommand(
      this.queue.redisClient,
      'moveToCompleted',
      [
        this.queue.getKey('active'),
        this.queue.getKey('completed'),
        jobKey,
        this.queue.getKey('active-leases'),
      ],
      [this.id, now.toString(), serializedReturn, token, removeMode],
    )

    if (Number(moved) !== 1) {
      return false
    }

    this.finishedOn = now
    this.returnvalue = returnvalue
    this.failedReason = undefined

    if (this.queue.events) {
      this.queue.events.emitJobCompleted(this.id, returnvalue)
    }

    // Isolate dependent unblocking so a transient Redis error never fails an already-completed job
    try {
      await this.processDependents()
    }
    catch (depErr) {
      this.queue.events?.emitError(toError(depErr))
    }

    return true
  }

  /**
   * Atomically move job to failed (terminal failure; honors `removeOnFail` and lease fencing).
   */
  async moveToFailed(err: unknown, failedReason?: string, leaseToken?: string): Promise<boolean> {
    const normalizedErr = toError(err)
    const jobKey = this.queue.getJobKey(this.id)
    const token = leaseToken ?? this.leaseToken ?? ''
    const removeMode = encodeRemoveMode(this.opts.removeOnFail)

    const nextStacktrace = [...(this.stacktrace || []), normalizedErr.stack || normalizedErr.message]
    if (nextStacktrace.length > 10) {
      nextStacktrace.splice(0, nextStacktrace.length - 10)
    }

    const reason = failedReason || normalizedErr.message || 'Job failed'
    const now = Date.now()

    const newAttempts = await scriptLoader.execCommand(
      this.queue.redisClient,
      'moveToFailed',
      [
        this.queue.getKey('active'),
        this.queue.getKey('failed'),
        jobKey,
        this.queue.getKey('active-leases'),
      ],
      [this.id, now.toString(), reason, safeJsonStringify(nextStacktrace, '[]'), token, removeMode],
    )

    if (Number(newAttempts) === 0 && token !== '') {
      return false
    }

    this.finishedOn = now
    this.failedReason = reason
    this.stacktrace = nextStacktrace
    this.attemptsMade = Number(newAttempts) || (this.attemptsMade + 1)

    if (this.queue.events) {
      this.queue.events.emitJobFailed(this.id, normalizedErr)
    }

    return true
  }

  /**
   * Atomically move a failed active attempt to the delayed set for backoff retry
   * without touching the `failed` list or setting `finishedOn`.
   */
  async moveToDelayedRetry(err: unknown, processAt: number, leaseToken?: string): Promise<boolean> {
    const normalizedErr = toError(err)
    const jobKey = this.queue.getJobKey(this.id)
    const token = leaseToken ?? this.leaseToken ?? ''

    const nextStacktrace = [...(this.stacktrace || []), normalizedErr.stack || normalizedErr.message]
    if (nextStacktrace.length > 10) {
      nextStacktrace.splice(0, nextStacktrace.length - 10)
    }

    const reason = normalizedErr.message || 'Job failed'
    const newAttempts = await scriptLoader.execCommand(
      this.queue.redisClient,
      'moveToDelayedRetry',
      [
        this.queue.getKey('active'),
        this.queue.getKey('delayed'),
        jobKey,
        this.queue.getKey('active-leases'),
      ],
      [this.id, Math.floor(processAt).toString(), reason, safeJsonStringify(nextStacktrace, '[]'), token],
    )

    if (Number(newAttempts) === 0 && token !== '') {
      return false
    }

    this.finishedOn = undefined
    this.processedOn = undefined
    this.heartbeatAt = undefined
    this.failedReason = reason
    this.stacktrace = nextStacktrace
    this.attemptsMade = Number(newAttempts) || (this.attemptsMade + 1)
    return true
  }

  /**
   * Atomically move a failed active attempt immediately back to the waiting list
   * without touching the `failed` list or setting `finishedOn`.
   */
  async retryImmediately(err: unknown, leaseToken?: string): Promise<boolean> {
    const normalizedErr = toError(err)
    const jobKey = this.queue.getJobKey(this.id)
    const token = leaseToken ?? this.leaseToken ?? ''

    const nextStacktrace = [...(this.stacktrace || []), normalizedErr.stack || normalizedErr.message]
    if (nextStacktrace.length > 10) {
      nextStacktrace.splice(0, nextStacktrace.length - 10)
    }

    const reason = normalizedErr.message || 'Job failed'
    const newAttempts = await scriptLoader.execCommand(
      this.queue.redisClient,
      'retryImmediate',
      [
        this.queue.getKey('active'),
        this.queue.getKey('waiting'),
        jobKey,
        this.queue.getKey('active-leases'),
      ],
      [this.id, reason, safeJsonStringify(nextStacktrace, '[]'), token],
    )

    if (Number(newAttempts) === 0 && token !== '') {
      return false
    }

    this.finishedOn = undefined
    this.processedOn = undefined
    this.heartbeatAt = undefined
    this.failedReason = reason
    this.stacktrace = nextStacktrace
    this.attemptsMade = Number(newAttempts) || (this.attemptsMade + 1)
    return true
  }

  /**
   * Atomically retry a job currently in the `failed` list.
   */
  async retry(): Promise<boolean> {
    const jobKey = this.queue.getJobKey(this.id)
    const retried = await scriptLoader.execCommand(
      this.queue.redisClient,
      'retryFailedJob',
      [
        this.queue.getKey('failed'),
        this.queue.getKey('waiting'),
        jobKey,
      ],
      [this.id],
    )

    if (Number(retried) !== 1) {
      return false
    }

    this.finishedOn = undefined
    this.failedReason = undefined
    this.processedOn = undefined
    this.heartbeatAt = undefined
    return true
  }

  /**
   * Remove the job from the queue.
   */
  async remove(): Promise<void> {
    await this.queue.removeJob(this.id)
  }

  /**
   * Process dependent jobs after this job succeeds, unblocking each dependent
   * at most once via atomic SREM.
   */
  private async processDependents(): Promise<void> {
    const dependentKey = `${this.queue.getJobKey(this.id)}:dependents`
    const dependents = await this.queue.redisClient.send('SMEMBERS', [dependentKey]) as string[]

    if (!dependents || dependents.length === 0) {
      return
    }

    for (const depJobId of dependents) {
      const dependentJob = await this.queue.getJob(depJobId)
      if (!dependentJob || !dependentJob.dependencies?.length) {
        continue
      }

      let allDependenciesSucceeded = true
      for (const dependencyId of dependentJob.dependencies) {
        if (dependencyId === this.id) continue
        const prereq = await this.queue.getJob(dependencyId)
        if (prereq && (!prereq.finishedOn || prereq.failedReason)) {
          allDependenciesSucceeded = false
          break
        }
      }

      if (allDependenciesSucceeded) {
        const processAt = dependentJob.opts.delay && dependentJob.opts.delay > 0
          ? Date.now() + dependentJob.opts.delay
          : 0
        await scriptLoader.execCommand(
          this.queue.redisClient,
          'unblockDependent',
          [
            this.queue.getKey('dependency-wait'),
            this.queue.getKey('waiting'),
            this.queue.getKey('delayed'),
          ],
          [depJobId, processAt.toString(), dependentJob.opts.lifo ? '1' : '0'],
        )
      }
    }

    await this.queue.redisClient.send('DEL', [dependentKey])
  }
}
