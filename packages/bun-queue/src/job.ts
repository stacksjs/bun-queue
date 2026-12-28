import type { Queue } from './queue'
import type { DeadLetterQueueOptions, JobOptions, JobState } from './types'
import { scriptLoader } from './commands'
import { encodePriorityScore, normalizeHash, parseJob, safeSerializeJobData, toError } from './utils'

export function encodeRemoveMode(option: boolean | number | undefined): string {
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
  expiresAt?: number
  traceparent?: string
  tracestate?: string
  /** Internal dedup key for job-lifetime deduplication (released on completion/failure). */
  dedupKey?: string
  /** True when `add()` enqueued nothing because this job already holds the deduplication id. */
  deduplicated?: boolean
  /** Internal active lease token owned by the currently executing worker attempt. */
  leaseToken?: string
  /** AbortSignal aborted on job timeout, lease loss, cancellation, or forced worker shutdown. */
  signal?: AbortSignal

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

  /** How long, in ms, the job stays with its worker without a heartbeat. */
  get leaseDuration(): number {
    const lease = Number(this.opts.lease)
    return lease > 0 ? lease : this.queue.stalledThreshold
  }

  /** The reason passed to `queue.cancelJob()`, if the job was cancelled. */
  async getCancelReason(): Promise<string | undefined> {
    const reason = await this.queue.redisClient.send('HGET', [this.queue.getJobKey(this.id), 'cancelReason'])
    return reason || undefined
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
    this.expiresAt = parsed.expiresAt
    this.traceparent = parsed.traceparent
    this.tracestate = parsed.tracestate
    this.dedupKey = parsed.dedupKey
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
   * Returns `'alive'`, `'lost'` (lease/hash lost), or `'cancelled'` (marked cancelled in Redis).
   */
  async heartbeatStatus(leaseToken?: string): Promise<'alive' | 'lost' | 'cancelled'> {
    const now = Date.now()
    const token = leaseToken ?? this.leaseToken ?? ''
    const renewed = Number(await scriptLoader.execCommand(
      this.queue.redisClient,
      'heartbeat',
      [
        this.queue.getKey('active'),
        this.queue.getKey('active-leases'),
        this.queue.getJobKey(this.id),
      ],
      [this.id, now.toString(), token],
    ))
    if (renewed === 2) return 'cancelled'
    if (renewed !== 1) return 'lost'
    this.heartbeatAt = now
    return 'alive'
  }

  /**
   * Prove the job's worker alive so the stalled-job checker leaves it running.
   * Returns false when the job is no longer active, its hash was removed, or its lease was taken over.
   */
  async heartbeat(leaseToken?: string): Promise<boolean> {
    return (await this.heartbeatStatus(leaseToken)) === 'alive'
  }

  /**
   * Fetch return values for all prerequisite jobs listed in `this.dependencies` (useful for FlowProducer parent jobs).
   */
  async getChildrenValues<R = any>(): Promise<Record<string, R>> {
    const depIds = this.dependencies ?? []
    if (depIds.length === 0) return {}
    const jobs = await this.queue.getJobsBatch(depIds)
    const out: Record<string, R> = {}
    for (let i = 0; i < depIds.length; i++) {
      const child = jobs[i]
      if (child) {
        out[depIds[i]] = child.returnvalue as R
      }
    }
    return out
  }

  /**
   * Atomically update job progress (0–100). No-ops safely if the job hash was already removed.
   */
  async updateProgress(progress: number): Promise<void> {
    if (!Number.isFinite(progress) || progress < 0 || progress > 100) {
      throw new Error('Progress must be a finite number between 0 and 100')
    }

    const jobKey = this.queue.getJobKey(this.id)
    const updated = Number(await scriptLoader.execCommand(
      this.queue.redisClient,
      'jobUpdateField',
      [jobKey],
      ['progress', progress.toString()],
    ))
    if (updated !== 1) return

    this.progress = progress

    if (this.queue.events) {
      this.queue.events.emitJobProgress(this.id, progress)
    }
  }

  /**
   * Atomically update the job's payload data only if the job hash still exists.
   */
  async updateData(data: T): Promise<boolean> {
    const jobKey = this.queue.getJobKey(this.id)
    const serialized = safeSerializeJobData(data)
    const updated = Number(await scriptLoader.execCommand(
      this.queue.redisClient,
      'jobUpdateField',
      [jobKey],
      ['data', serialized],
    ))
    if (updated !== 1) return false

    this.data = data
    return true
  }

  /**
   * Atomically append a log line to this job's capped log list (`${jobKey}:logs`)
   * only if the job hash still exists.
   */
  async log(entry: string, maxLogs = 100): Promise<void> {
    const jobKey = this.queue.getJobKey(this.id)
    const logsKey = `${jobKey}:logs`
    const stamped = `[${new Date().toISOString()}] ${entry}`
    const cap = Number.isFinite(maxLogs) && maxLogs > 0 ? Math.floor(maxLogs) : 0
    await scriptLoader.execCommand(
      this.queue.redisClient,
      'jobLog',
      [jobKey, logsKey],
      [stamped, cap.toString()],
    )
  }

  /**
   * Read log lines recorded for this job via `job.log()`.
   */
  async getLogs(start = 0, end = -1): Promise<string[]> {
    const logsKey = `${this.queue.getJobKey(this.id)}:logs`
    const rows = await this.queue.redisClient.send('LRANGE', [logsKey, start.toString(), end.toString()])
    return Array.isArray(rows) ? rows.map(String) : []
  }

  /**
   * Atomically inspect the current state of this job in a single RTT.
   */
  async getState(): Promise<JobState> {
    const state = await scriptLoader.execCommand(
      this.queue.redisClient,
      'jobGetState',
      [
        this.queue.getKey('active'),
        this.queue.getKey('waiting'),
        this.queue.getKey('prioritized'),
        this.queue.getKey('delayed'),
        this.queue.getKey('paused'),
        this.queue.getKey('dependency-wait'),
        this.queue.getKey('completed'),
        this.queue.getKey('failed'),
      ],
      [this.id],
    )
    return (typeof state === 'string' ? state : 'unknown') as JobState
  }

  /**
   * Retrieve return values from all prerequisite jobs listed in `this.dependencies`.
   */
  async getDependencyValues(): Promise<Record<string, any>> {
    const out: Record<string, any> = {}
    if (!this.dependencies || this.dependencies.length === 0) return out
    const jobs = await Promise.all(this.dependencies.map(id => this.queue.getJob(id)))
    for (let i = 0; i < this.dependencies.length; i++) {
      const dep = jobs[i]
      if (dep) {
        out[this.dependencies[i]] = dep.returnvalue
      }
    }
    return out
  }

  /**
   * Wait until this job completes or permanently fails, resolving with its return value
   * or rejecting with its failure error, removal/queue-close error, or timeout error.
   * Subscribes BEFORE checking Redis state (eliminating lost-event races) and optionally
   * polls Redis so cross-process completions are observed reliably.
   */
  async waitUntilFinished(timeoutMs = 30000, pollIntervalMs = 250): Promise<any> {
    return new Promise((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      let pollTimer: ReturnType<typeof setInterval> | null = null
      let pollInFlight = false

      const cleanup = () => {
        this.queue.events.off('jobCompleted', onCompleted)
        this.queue.events.off('jobFailed', onFailed)
        this.queue.events.off('jobRemoved', onRemoved)
        this.queue.events.off('queueClosed', onClosed)
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (pollTimer) {
          clearInterval(pollTimer)
          pollTimer = null
        }
      }

      const finishResolve = (val: any) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(val)
      }

      const finishReject = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }

      const onCompleted = (jobId: string, result: any) => {
        if (jobId !== this.id) return
        finishResolve(result)
      }

      const onFailed = (jobId: string, error: Error) => {
        if (jobId !== this.id) return
        finishReject(toError(error))
      }

      const onRemoved = (jobId: string) => {
        if (jobId !== this.id) return
        finishReject(new Error(`Job ${this.id} was removed before finishing`))
      }

      const onClosed = () => {
        finishReject(new Error(`Queue ${this.queue.name} closed while waiting for job ${this.id}`))
      }

      // Subscribe FIRST to prevent lost-event race window
      this.queue.events.on('jobCompleted', onCompleted)
      this.queue.events.on('jobFailed', onFailed)
      this.queue.events.on('jobRemoved', onRemoved)
      this.queue.events.on('queueClosed', onClosed)

      const inspectOnce = async (isInitial: boolean) => {
        if (settled || pollInFlight) return
        pollInFlight = true
        try {
          const current = await this.queue.getJob(this.id)
          if (settled) return
          if (!current) {
            // Job hash missing (either removeOnComplete/removeOnFail deleted it, or removed).
            // Give in-process event delivery a microtask before concluding it disappeared.
            if (!isInitial) {
              if (this.opts.removeOnComplete === true) {
                finishResolve(undefined)
              }
              else {
                finishReject(new Error(`Job ${this.id} no longer exists (removed or evicted)`))
              }
            }
            return
          }
          if (current.finishedOn) {
            if (current.failedReason) {
              finishReject(new Error(current.failedReason))
            }
            else {
              finishResolve(current.returnvalue)
            }
          }
        }
        catch {
          // Ignore transient poll errors; timeout or next poll will handle it
        }
        finally {
          pollInFlight = false
        }
      }

      void inspectOnce(true)

      if (pollIntervalMs > 0 && Number.isFinite(pollIntervalMs)) {
        pollTimer = setInterval(() => {
          void inspectOnce(false)
        }, Math.max(25, Math.floor(pollIntervalMs)))
        if (typeof pollTimer.unref === 'function') pollTimer.unref()
      }

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          finishReject(new Error(`Timed out waiting for job ${this.id} after ${timeoutMs}ms`))
        }, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      }
    })
  }

  private getPriorityScoreArg(): string {
    return typeof this.opts.priority === 'number' && Number.isFinite(this.opts.priority)
      ? encodePriorityScore(this.opts.priority).toString()
      : ''
  }

  private async unlinkEvictedJobs(evictedIds: string[]): Promise<void> {
    if (evictedIds.length === 0) return
    const keysToDelete: string[] = []
    for (const id of evictedIds) {
      const k = this.queue.getJobKey(id)
      keysToDelete.push(k, `${k}:dependents`, `${k}:logs`, `${k}:pending-deps`)
    }
    const chunkSize = 200
    for (let i = 0; i < keysToDelete.length; i += chunkSize) {
      const batch = keysToDelete.slice(i, i + chunkSize)
      try {
        await this.queue.redisClient.send('UNLINK', batch)
      }
      catch {
        await this.queue.redisClient.send('DEL', batch).catch(() => {})
      }
    }
  }

  /** Where a job that has not started yet may be, for the scripts that finish a job. */
  private idleKeys(): string[] {
    return ['waiting', 'prioritized', 'delayed', 'paused', 'delayed-priorities', 'dependency-wait']
      .map(group => this.queue.getKey(group))
  }

  /**
   * Atomically move job to completed (honoring `removeOnComplete` with evicted hash cleanup and lease fencing).
   */
  async moveToCompleted(returnvalue: any = null, leaseToken?: string): Promise<boolean> {
    const jobKey = this.queue.getJobKey(this.id)
    const now = Date.now()
    const token = leaseToken ?? this.leaseToken ?? ''
    const removeMode = encodeRemoveMode(this.opts.removeOnComplete)
    const serializedReturn = safeJsonStringify(returnvalue, 'null')

    const rawReply = await scriptLoader.execCommand(
      this.queue.redisClient,
      'moveToCompleted',
      [
        this.queue.getKey('active'),
        this.queue.getKey('completed'),
        jobKey,
        this.queue.getKey('active-leases'),
        ...this.idleKeys(),
        this.queue.getKey('failed'),
      ],
      [this.id, now.toString(), serializedReturn, token, removeMode, '1'],
    )

    const status = Array.isArray(rawReply) ? Number(rawReply[0]) : Number(rawReply)
    const evictedIds = Array.isArray(rawReply) ? rawReply.slice(1).map(String) : []

    if (status !== 1) {
      return false
    }

    if (evictedIds.length > 0) {
      await this.unlinkEvictedJobs(evictedIds)
    }
    if (removeMode === '1' || removeMode === 'cap:0') {
      await this.queue.redisClient.send('DEL', [`${jobKey}:logs`, `${jobKey}:pending-deps`]).catch(() => {})
    }

    this.finishedOn = now
    this.returnvalue = returnvalue
    this.failedReason = undefined

    this.queue.recordFinished(this, 'completed')
    await this.queue.releaseHeldIds(this)

    if (this.queue.events) {
      this.queue.events.emitJobCompleted(this.id, returnvalue)
    }

    // Isolate dependent unblocking so a transient Redis error never fails an already-completed job
    try {
      await this.processDependents(false)
    }
    catch (depErr) {
      this.queue.events?.emitError(toError(depErr))
    }

    return true
  }

  /**
   * Atomically move job to failed (terminal failure; honors `removeOnFail` with evicted hash cleanup and lease fencing).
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

    const rawReply = await scriptLoader.execCommand(
      this.queue.redisClient,
      'moveToFailed',
      [
        this.queue.getKey('active'),
        this.queue.getKey('failed'),
        jobKey,
        this.queue.getKey('active-leases'),
        ...this.idleKeys(),
        this.queue.getKey('completed'),
      ],
      [this.id, now.toString(), reason, safeJsonStringify(nextStacktrace, '[]'), token, removeMode, '1'],
    )

    const newAttempts = Array.isArray(rawReply) ? Number(rawReply[0]) : Number(rawReply)
    const evictedIds = Array.isArray(rawReply) ? rawReply.slice(1).map(String) : []

    if (newAttempts === 0) {
      return false
    }

    if (evictedIds.length > 0) {
      await this.unlinkEvictedJobs(evictedIds)
    }
    if (removeMode === '1' || removeMode === 'cap:0') {
      await this.queue.redisClient.send('DEL', [`${jobKey}:logs`, `${jobKey}:pending-deps`]).catch(() => {})
    }

    this.finishedOn = now
    this.failedReason = reason
    this.stacktrace = nextStacktrace
    this.attemptsMade = newAttempts || (this.attemptsMade + 1)

    this.queue.recordFinished(this, 'failed')
    await this.queue.releaseHeldIds(this)

    if (this.queue.events) {
      this.queue.events.emitJobFailed(this.id, normalizedErr)
    }

    // Handle dependents configured with `onDependencyFail: 'fail' | 'ignore'`
    try {
      await this.processDependents(true, reason)
    }
    catch (depErr) {
      this.queue.events?.emitError(toError(depErr))
    }

    return true
  }

  /**
   * Atomically move a failed active attempt to the delayed set for backoff retry
   * without touching the `failed` list or setting `finishedOn`.
   */
  async moveToDelayedRetry(
    err: unknown,
    processAt: number,
    leaseToken?: string,
    preserveAttempt = false,
  ): Promise<boolean> {
    const normalizedErr = toError(err)
    const jobKey = this.queue.getJobKey(this.id)
    const token = leaseToken ?? this.leaseToken ?? ''

    const nextStacktrace = preserveAttempt
      ? [...(this.stacktrace || [])]
      : [...(this.stacktrace || []), normalizedErr.stack || normalizedErr.message]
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
        this.queue.getKey('delayed-priorities'),
      ],
      [
        this.id,
        Math.floor(processAt).toString(),
        reason,
        safeJsonStringify(nextStacktrace, '[]'),
        token,
        preserveAttempt ? '1' : '0',
        this.getPriorityScoreArg(),
      ],
    )

    if (Number(newAttempts) === 0) {
      return false
    }

    this.finishedOn = undefined
    this.processedOn = undefined
    this.heartbeatAt = undefined
    if (!preserveAttempt) {
      this.failedReason = reason
      this.stacktrace = nextStacktrace
      this.attemptsMade = Number(newAttempts) || (this.attemptsMade + 1)
    }
    return true
  }

  /**
   * Atomically move a failed active attempt immediately back to the waiting list
   * without touching the `failed` list or setting `finishedOn`.
   */
  async retryImmediately(err: unknown, leaseToken?: string, preserveAttempt = false): Promise<boolean> {
    const normalizedErr = toError(err)
    const jobKey = this.queue.getJobKey(this.id)
    const token = leaseToken ?? this.leaseToken ?? ''

    const nextStacktrace = preserveAttempt
      ? [...(this.stacktrace || [])]
      : [...(this.stacktrace || []), normalizedErr.stack || normalizedErr.message]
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
        this.queue.getKey('prioritized'),
      ],
      [
        this.id,
        reason,
        safeJsonStringify(nextStacktrace, '[]'),
        token,
        preserveAttempt ? '1' : '0',
        this.getPriorityScoreArg(),
      ],
    )

    if (Number(newAttempts) === 0) {
      return false
    }

    this.finishedOn = undefined
    this.processedOn = undefined
    this.heartbeatAt = undefined
    if (!preserveAttempt) {
      this.failedReason = reason
      this.stacktrace = nextStacktrace
      this.attemptsMade = Number(newAttempts) || (this.attemptsMade + 1)
    }
    this.queue.wakeWorker()
    return true
  }

  /**
   * Atomically retry a job currently in the `failed` list, optionally with new data.
   * Clears a cancellation or an expired TTL, which would otherwise fail the job again at once.
   * Returns false, changing nothing, when the job is not failed.
   */
  async retry(data?: T): Promise<boolean> {
    const jobKey = this.queue.getJobKey(this.id)
    const retried = await scriptLoader.execCommand(
      this.queue.redisClient,
      'retryFailedJob',
      [
        this.queue.getKey('failed'),
        this.queue.getKey('waiting'),
        jobKey,
        this.queue.getKey('prioritized'),
      ],
      [this.id, this.getPriorityScoreArg(), data === undefined ? '' : JSON.stringify(data)],
    )

    if (Number(retried) !== 1) {
      return false
    }

    if (data !== undefined) this.data = data
    this.expiresAt = undefined

    this.finishedOn = undefined
    this.failedReason = undefined
    this.processedOn = undefined
    this.heartbeatAt = undefined
    this.queue.wakeWorker()
    return true
  }

  /**
   * Remove the job from the queue.
   */
  async remove(): Promise<void> {
    await this.queue.removeJob(this.id)
  }

  /**
   * Cascade failure to dependent jobs (also invoked by StalledJobChecker on terminal stall failure).
   */
  async cascadeDependentsOnFailure(failReason?: string): Promise<void> {
    await this.processDependents(true, failReason)
  }

  /**
   * Process dependent jobs after this job finishes (either completed or permanently failed).
   * Uses `${depJobKey}:pending-deps` for O(D) resolution without false unblocking when
   * prerequisites are deleted via `removeOnFail: true`.
   */
  private async processDependents(failed: boolean, failReason?: string): Promise<void> {
    const dependentKey = `${this.queue.getJobKey(this.id)}:dependents`
    const dependents = await this.queue.redisClient.send('SMEMBERS', [dependentKey]) as string[]

    if (!dependents || dependents.length === 0) {
      return
    }

    let unblockedAny = false

    for (const depJobId of dependents) {
      const dependentJob = await this.queue.getJob(depJobId)
      if (!dependentJob || !dependentJob.dependencies?.length) {
        continue
      }

      const pendingKey = `${this.queue.getJobKey(depJobId)}:pending-deps`

      if (failed) {
        const policy = dependentJob.opts.onDependencyFail ?? 'wait'
        if (policy === 'wait') {
          continue
        }
        if (policy === 'fail') {
          const removed = Number(await this.queue.redisClient.send('SREM', [this.queue.getKey('dependency-wait'), depJobId]))
          if (removed > 0) {
            await this.queue.redisClient.send('DEL', [pendingKey]).catch(() => {})
            const cascadeErr = new Error(`Prerequisite job ${this.id} failed: ${failReason || 'unknown error'}`)
            const moved = await dependentJob.moveToFailed(cascadeErr)
            if (moved) {
              await this.queue.onJobFailed(dependentJob).catch(() => {})
              const perJobDlq = typeof dependentJob.opts.deadLetter === 'object' && dependentJob.opts.deadLetter !== null
                ? dependentJob.opts.deadLetter as DeadLetterQueueOptions
                : undefined
              const useDeadLetter = dependentJob.opts.deadLetter !== undefined
                ? (perJobDlq ? perJobDlq.enabled !== false : Boolean(dependentJob.opts.deadLetter))
                : Boolean(this.queue.getDefaultDeadLetterOptions()?.enabled)
              if (useDeadLetter) {
                await this.queue.moveJobToDeadLetter(dependentJob, cascadeErr.message, perJobDlq).catch(() => {})
              }
            }
          }
          continue
        }
        // policy === 'ignore': fall through to resolve this prerequisite
      }

      // Fast O(1) resolution via pending-deps set; fall back to legacy scan if pending-deps absent
      const hasPendingSet = await this.queue.redisClient.exists(pendingKey)
      let allDependenciesSatisfied = false

      if (hasPendingSet) {
        await this.queue.redisClient.send('SREM', [pendingKey, this.id])
        const remaining = Number(await this.queue.redisClient.send('SCARD', [pendingKey]))
        allDependenciesSatisfied = remaining === 0
      }
      else {
        allDependenciesSatisfied = true
        for (const dependencyId of dependentJob.dependencies) {
          if (dependencyId === this.id) continue
          const prereq = await this.queue.getJob(dependencyId)
          const allowFailed = dependentJob.opts.onDependencyFail === 'ignore'
          if (!prereq || !prereq.finishedOn || (!allowFailed && prereq.failedReason)) {
            allDependenciesSatisfied = false
            break
          }
        }
      }

      if (allDependenciesSatisfied) {
        const processAt = dependentJob.opts.delay && dependentJob.opts.delay > 0
          ? Date.now() + dependentJob.opts.delay
          : 0
        const prioScore = typeof dependentJob.opts.priority === 'number' && Number.isFinite(dependentJob.opts.priority)
          ? encodePriorityScore(dependentJob.opts.priority).toString()
          : ''
        const unblocked = await scriptLoader.execCommand(
          this.queue.redisClient,
          'unblockDependent',
          [
            this.queue.getKey('dependency-wait'),
            this.queue.getKey('waiting'),
            this.queue.getKey('delayed'),
            this.queue.getKey('prioritized'),
            this.queue.getKey('delayed-priorities'),
          ],
          [depJobId, processAt.toString(), dependentJob.opts.lifo ? '1' : '0', prioScore],
        )
        if (Number(unblocked) === 1 && processAt === 0) {
          unblockedAny = true
        }
      }
    }

    if (!failed || this.opts.removeOnFail === true) {
      await this.queue.redisClient.send('DEL', [dependentKey]).catch(() => {})
    }

    if (unblockedAny) {
      this.queue.wakeWorker()
    }
  }
}
