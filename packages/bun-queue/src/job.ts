import type { Queue } from './queue'
import type { JobOptions, JobState } from './types'
import { scriptLoader } from './commands'
import { normalizeHash, parseJob, safeSerializeJobData, toError } from './utils'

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
  /** Internal active lease token owned by the currently executing worker attempt. */
  leaseToken?: string
  /** AbortSignal aborted on job timeout, lease loss, or forced worker shutdown. */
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
   * Returns false when the job is no longer active, its hash was removed, or its lease was taken over.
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
   * Update job progress (0–100). No-ops safely if the job hash was already removed.
   */
  async updateProgress(progress: number): Promise<void> {
    if (!Number.isFinite(progress) || progress < 0 || progress > 100) {
      throw new Error('Progress must be a finite number between 0 and 100')
    }

    const jobKey = this.queue.getJobKey(this.id)
    const exists = await this.queue.redisClient.exists(jobKey)
    if (!exists) return

    await this.queue.redisClient.send('HSET', [jobKey, 'progress', progress.toString()])
    this.progress = progress

    if (this.queue.events) {
      this.queue.events.emitJobProgress(this.id, progress)
    }
  }

  /**
   * Update the job's payload data if the job still exists.
   */
  async updateData(data: T): Promise<boolean> {
    const jobKey = this.queue.getJobKey(this.id)
    const exists = await this.queue.redisClient.exists(jobKey)
    if (!exists) return false

    const serialized = safeSerializeJobData(data)
    await this.queue.redisClient.send('HSET', [jobKey, 'data', serialized])
    this.data = data
    return true
  }

  /**
   * Append a log line to this job's capped log list (`${jobKey}:logs`).
   */
  async log(entry: string, maxLogs = 100): Promise<void> {
    const logsKey = `${this.queue.getJobKey(this.id)}:logs`
    const stamped = `[${new Date().toISOString()}] ${entry}`
    await this.queue.redisClient.send('RPUSH', [logsKey, stamped])
    if (Number.isFinite(maxLogs) && maxLogs > 0) {
      await this.queue.redisClient.send('LTRIM', [logsKey, (-Math.floor(maxLogs)).toString(), '-1'])
    }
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
   * Inspect the current state of this job in Redis.
   */
  async getState(): Promise<JobState> {
    const [
      activePos,
      waitingPos,
      prioritizedScore,
      delayedScore,
      pausedPos,
      depMember,
      completedPos,
      failedPos,
    ] = await Promise.all([
      this.queue.redisClient.send('LPOS', [this.queue.getKey('active'), this.id]),
      this.queue.redisClient.send('LPOS', [this.queue.getKey('waiting'), this.id]),
      this.queue.redisClient.send('ZSCORE', [this.queue.getKey('prioritized'), this.id]),
      this.queue.redisClient.send('ZSCORE', [this.queue.getKey('delayed'), this.id]),
      this.queue.redisClient.send('LPOS', [this.queue.getKey('paused'), this.id]),
      this.queue.redisClient.send('SISMEMBER', [this.queue.getKey('dependency-wait'), this.id]),
      this.queue.redisClient.send('LPOS', [this.queue.getKey('completed'), this.id]),
      this.queue.redisClient.send('LPOS', [this.queue.getKey('failed'), this.id]),
    ])

    if (activePos !== null && activePos !== undefined) return 'active'
    if ((waitingPos !== null && waitingPos !== undefined) || (prioritizedScore !== null && prioritizedScore !== undefined)) return 'waiting'
    if (delayedScore !== null && delayedScore !== undefined) return 'delayed'
    if (pausedPos !== null && pausedPos !== undefined) return 'paused'
    if (Number(depMember) === 1) return 'dependency-wait'
    if (completedPos !== null && completedPos !== undefined) return 'completed'
    if (failedPos !== null && failedPos !== undefined) return 'failed'
    return 'unknown'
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
   * or rejecting with its failure error / timeout error.
   */
  async waitUntilFinished(timeoutMs = 30000): Promise<any> {
    const current = await this.queue.getJob(this.id)
    if (current?.finishedOn) {
      if (current.failedReason) throw new Error(current.failedReason)
      return current.returnvalue
    }

    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null

      const cleanup = () => {
        this.queue.events.off('jobCompleted', onCompleted)
        this.queue.events.off('jobFailed', onFailed)
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      }

      const onCompleted = (jobId: string, result: any) => {
        if (jobId !== this.id) return
        cleanup()
        resolve(result)
      }

      const onFailed = (jobId: string, error: Error) => {
        if (jobId !== this.id) return
        cleanup()
        reject(error)
      }

      this.queue.events.on('jobCompleted', onCompleted)
      this.queue.events.on('jobFailed', onFailed)

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          cleanup()
          reject(new Error(`Timed out waiting for job ${this.id} after ${timeoutMs}ms`))
        }, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      }
    })
  }

  private async unlinkEvictedJobs(evictedIds: string[]): Promise<void> {
    if (evictedIds.length === 0) return
    const keysToDelete: string[] = []
    for (const id of evictedIds) {
      const k = this.queue.getJobKey(id)
      keysToDelete.push(k, `${k}:dependents`, `${k}:logs`)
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
      await this.queue.redisClient.send('DEL', [`${jobKey}:logs`]).catch(() => {})
    }

    this.finishedOn = now
    this.returnvalue = returnvalue
    this.failedReason = undefined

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
      await this.queue.redisClient.send('DEL', [`${jobKey}:logs`]).catch(() => {})
    }

    this.finishedOn = now
    this.failedReason = reason
    this.stacktrace = nextStacktrace
    this.attemptsMade = newAttempts || (this.attemptsMade + 1)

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
      ],
      [
        this.id,
        Math.floor(processAt).toString(),
        reason,
        safeJsonStringify(nextStacktrace, '[]'),
        token,
        preserveAttempt ? '1' : '0',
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
      ],
      [
        this.id,
        reason,
        safeJsonStringify(nextStacktrace, '[]'),
        token,
        preserveAttempt ? '1' : '0',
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
   * Process dependent jobs after this job finishes (either completed or permanently failed).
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

      if (failed) {
        const policy = dependentJob.opts.onDependencyFail ?? 'wait'
        if (policy === 'wait') {
          continue
        }
        if (policy === 'fail') {
          const removed = Number(await this.queue.redisClient.send('SREM', [this.queue.getKey('dependency-wait'), depJobId]))
          if (removed > 0) {
            await dependentJob.moveToFailed(new Error(`Prerequisite job ${this.id} failed: ${failReason || 'unknown error'}`))
          }
          continue
        }
        // policy === 'ignore': fall through to check remaining deps
      }

      let allDependenciesSatisfied = true
      for (const dependencyId of dependentJob.dependencies) {
        if (dependencyId === this.id) continue
        const prereq = await this.queue.getJob(dependencyId)
        const allowFailed = dependentJob.opts.onDependencyFail === 'ignore'
        if (prereq && (!prereq.finishedOn || (!allowFailed && prereq.failedReason))) {
          allDependenciesSatisfied = false
          break
        }
      }

      if (allDependenciesSatisfied) {
        const processAt = dependentJob.opts.delay && dependentJob.opts.delay > 0
          ? Date.now() + dependentJob.opts.delay
          : 0
        const unblocked = await scriptLoader.execCommand(
          this.queue.redisClient,
          'unblockDependent',
          [
            this.queue.getKey('dependency-wait'),
            this.queue.getKey('waiting'),
            this.queue.getKey('delayed'),
          ],
          [depJobId, processAt.toString(), dependentJob.opts.lifo ? '1' : '0'],
        )
        if (Number(unblocked) === 1 && processAt === 0) {
          unblockedAny = true
        }
      }
    }

    if (!failed) {
      await this.queue.redisClient.send('DEL', [dependentKey])
    }

    if (unblockedAny) {
      this.queue.wakeWorker()
    }
  }
}
