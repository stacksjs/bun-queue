import type { RedisClient } from 'bun'
import type { CronJobOptions } from './cron-scheduler'
import type { JobContract } from './job-base'
import type { JobProcessor } from './job-processor'
import type { RateLimitResult } from './rate-limiter'
import type { DeadLetterQueueOptions, JobOptions, JobStatus, LogLevel, QueueConfig } from './types'
import { CleanupService } from './cleanup'
import { scriptLoader } from './commands'
import { config } from './config'
import { CronScheduler } from './cron-scheduler'
import { DeadLetterQueue } from './dead-letter-queue'
import { DistributedLock } from './distributed-lock'
import { JobEvents } from './events'
import { Job } from './job'
import { createJobProcessor } from './job-processor'
import { LeaderElection } from './leader-election'
import { createLogger } from './logger'
import { Metrics } from './metrics'
import { RateLimiter } from './rate-limiter'
import { StalledJobChecker } from './stalled-checker'
import {
  generateId,
  getRedisClient,
  hasExternalClient,
  mergeOptions,
  normalizeHash,
  scanKeys,
  toError,
} from './utils'
import { WorkCoordinator } from './work-coordinator'
import { LockContentionError, Worker } from './worker'

export class Queue<T = any> {
  name: string
  prefix: string
  redisClient: RedisClient
  keyPrefix: string
  events: JobEvents
  private readonly ownsRedisClient: boolean
  private readonly logLevel: LogLevel
  private worker: Worker<T> | null = null
  private metrics: Metrics | null = null
  private cleanupService: CleanupService | null = null
  private stalledChecker: StalledJobChecker | null = null
  /** How long an active job may go without a heartbeat (ms); see `QueueConfig.stalledThreshold`. */
  readonly stalledThreshold: number
  protected readonly logger: ReturnType<typeof createLogger> = createLogger()
  private limiter: RateLimiter | null = null
  private defaultJobOptions: JobOptions | undefined
  private lock: DistributedLock | null = null
  private cronScheduler: CronScheduler | null = null
  private deadLetterQueue: DeadLetterQueue<T> | null = null
  private defaultDeadLetterOptions: DeadLetterQueueOptions | undefined
  private leaderElection: LeaderElection | null = null
  private workCoordinator: WorkCoordinator | null = null
  private instanceId: string
  private horizontalScalingEnabled = false
  private initialization: Promise<void>
  private initializationError: Error | null = null
  private closed = false
  private jobProcessor: JobProcessor
  private _horizontalScalingInterval: ReturnType<typeof setInterval> | null = null

  constructor(name: string, options?: QueueConfig) {
    this.name = name
    this.prefix = options?.prefix ?? config.prefix ?? 'queue'
    this.ownsRedisClient = !hasExternalClient(options)
    this.redisClient = getRedisClient(options)
    this.keyPrefix = `${this.prefix}:${this.name}`
    this.events = new JobEvents(name)
    this.defaultJobOptions = options?.defaultJobOptions
    this.instanceId = options?.horizontalScaling?.instanceId || generateId()
    this.logLevel = options?.logLevel ?? config.logLevel ?? 'info'

    this.logger.setLevel(this.logLevel)

    this.jobProcessor = createJobProcessor({
      logLevel: this.logLevel,
    })

    // Initialize metrics only when explicitly enabled (respecting `enabled: false`)
    const metricsEnabled = options?.metrics?.enabled ?? config.metrics?.enabled ?? false
    if (metricsEnabled) {
      const collectInterval = options?.metrics?.collectInterval ?? config.metrics?.collectInterval ?? 30000
      this.metrics = new Metrics(this, collectInterval)
      this.logger.debug(`Metrics enabled for queue ${name}`)
    }

    // Initialize stalled job checker (respecting `0` to disable)
    const stalledJobCheckInterval = options?.stalledJobCheckInterval ?? config.stalledJobCheckInterval
    const maxStalledJobRetries = options?.maxStalledJobRetries ?? config.maxStalledJobRetries ?? 3
    this.stalledThreshold = options?.stalledThreshold ?? config.stalledThreshold ?? 30000

    if (stalledJobCheckInterval && stalledJobCheckInterval > 0) {
      this.stalledChecker = new StalledJobChecker(this, stalledJobCheckInterval, maxStalledJobRetries, this.logLevel)
    }

    if (options?.limiter) {
      this.limiter = new RateLimiter(this, options.limiter)
      this.logger.debug(`Rate limiter configured for queue ${name}`)
    }

    // Scope distributed lock prefix to this queue so custom jobIds never collide across queues
    if (options?.distributedLock !== false) {
      this.lock = new DistributedLock(this.redisClient, `${this.keyPrefix}:lock`)
      this.logger.debug(`Distributed lock system initialized for queue ${name}`)
    }

    this.cronScheduler = new CronScheduler(this)
    this.logger.debug(`Cron scheduler initialized for queue ${name}`)

    this.defaultDeadLetterOptions = options?.defaultDeadLetterOptions
    if (options?.defaultDeadLetterOptions?.enabled) {
      this.deadLetterQueue = new DeadLetterQueue<T>(this, options.defaultDeadLetterOptions)
      this.logger.debug(`Dead letter queue initialized for queue ${name}`)
    }

    if (options?.horizontalScaling?.enabled) {
      this.horizontalScalingEnabled = true
      this.initializeHorizontalScaling(options)
    }

    this.initialization = this.init()
  }

  getLogLevel(): LogLevel {
    return this.logLevel
  }

  private initializeHorizontalScaling(options: QueueConfig): void {
    const hsOptions = options.horizontalScaling || {}

    this.leaderElection = new LeaderElection(this.redisClient, {
      keyPrefix: `${this.prefix}:${this.name}:leader`,
      instanceId: this.instanceId,
      heartbeatInterval: hsOptions.leaderElection?.heartbeatInterval,
      leaderTimeout: hsOptions.leaderElection?.leaderTimeout,
      onBecomeLeader: () => this.handleBecomeLeader(),
      onLeadershipLost: () => this.handleLeadershipLost(),
      onLeaderChanged: leaderId => this.handleLeaderChanged(leaderId),
    })

    this.workCoordinator = new WorkCoordinator(this.redisClient, {
      keyPrefix: hsOptions.workCoordination?.keyPrefix || `${this.prefix}:${this.name}:coordinator`,
      instanceId: this.instanceId,
      pollInterval: hsOptions.workCoordination?.pollInterval,
      jobsPerWorker: hsOptions.jobsPerWorker ?? 10,
      maxWorkersPerInstance: hsOptions.maxWorkersPerInstance ?? 10,
      isLeader: () => this.isLeader(),
      getPendingJobCount: async () => {
        const counts = await this.getJobCounts()
        return counts.waiting + counts.active + counts.delayed
      },
    })

    this.logger.info(`Horizontal scaling initialized for queue ${this.name} with instance ID ${this.instanceId}`)
  }

  private handleBecomeLeader(): void {
    this.logger.info(`Instance ${this.instanceId} became the leader for queue ${this.name}`)
    if (!this.cleanupService && !this.closed) {
      this.cleanupService = new CleanupService(this)
      this.cleanupService.start()
    }
  }

  private handleLeadershipLost(): void {
    this.logger.info(`Instance ${this.instanceId} lost leadership for queue ${this.name}`)
    if (this.horizontalScalingEnabled && this.cleanupService) {
      void this.cleanupService.stop()
      this.cleanupService = null
    }
  }

  private handleLeaderChanged(leaderId: string): void {
    this.logger.info(`Leader changed to ${leaderId} for queue ${this.name}`)
  }

  private async init(): Promise<void> {
    try {
      await scriptLoader.load(this.redisClient)
      if (this.closed) return
      if (this.stalledChecker) {
        this.stalledChecker.start()
        this.logger.debug(`Stalled job checker started for queue ${this.name}`)
      }
      this.events.emitReady()
      this.logger.info(`Queue ${this.name} initialized successfully`)
    }
    catch (err) {
      this.initializationError = toError(err)
      this.logger.error(`Error initializing queue ${this.name}: ${this.initializationError.message}`)
      this.events.emitError(this.initializationError)
    }
  }

  async ensureReady(): Promise<void> {
    await this.initialization
    if (this.initializationError) throw this.initializationError
    if (this.closed) throw new Error(`Queue ${this.name} is closed`)
  }

  /**
   * Add a job to the queue with rate limiting, dependency tracking, and FIFO/LIFO ordering.
   */
  async add(data: T, options?: JobOptions): Promise<Job<T>> {
    return this.addInternal(data, options, true)
  }

  /**
   * Store a job in Redis without enqueuing onto `waiting` or `delayed` (used by BatchProcessor
   * so normal queue workers do not double-process batch jobs).
   */
  async addBatchJob(data: T, options?: JobOptions): Promise<Job<T>> {
    return this.addInternal(data, options, false)
  }

  private async addInternal(data: T, options: JobOptions | undefined, enqueue: boolean): Promise<Job<T>> {
    try {
      await this.ensureReady()

      const opts = mergeOptions(options, this.defaultJobOptions)

      // Check rate limit if configured; delay instead of recursing infinitely
      if (this.limiter && enqueue) {
        const limiterResult = await this.limiter.check(data)
        if (limiterResult.limited) {
          this.logger.warn(`Rate limit exceeded, delaying job by ${limiterResult.resetIn}ms`)
          const rateDelay = Math.max(limiterResult.resetIn, 1)
          opts.delay = Math.max(opts.delay ?? 0, rateDelay)
        }
      }

      const jobId = opts.jobId || generateId()
      const timestamp = Date.now()
      const jobKey = this.getJobKey(jobId)

      // Deduplicate explicit jobId if an active/existing job with that ID already exists
      if (opts.jobId) {
        const alreadyExists = await this.redisClient.exists(jobKey)
        if (alreadyExists) {
          const existing = await this.getJob(jobId)
          if (existing) {
            return existing
          }
        }
      }

      const dependencies = opts.dependsOn
        ? (Array.isArray(opts.dependsOn) ? opts.dependsOn : [opts.dependsOn])
        : undefined

      const serializedData = JSON.stringify(data === undefined ? null : data)
      const serializedOpts = JSON.stringify(opts)
      const delayMs = opts.delay && opts.delay > 0 ? opts.delay : 0

      // Store job hash using HSET (avoiding deprecated HMSET)
      const fields: string[] = [
        'id',
        jobId,
        'name',
        this.name,
        'data',
        serializedData,
        'timestamp',
        timestamp.toString(),
        'delay',
        delayMs.toString(),
        'opts',
        serializedOpts,
        'attemptsMade',
        '0',
        'stalledCount',
        '0',
        'progress',
        '0',
      ]
      if (dependencies && dependencies.length > 0) {
        fields.push('dependencies', JSON.stringify(dependencies))
      }

      await this.redisClient.send('HSET', [jobKey, ...fields])

      // Register as dependent BEFORE checking completion to eliminate lost-wakeup races
      let hasPendingDependency = false
      if (enqueue && dependencies && dependencies.length > 0) {
        await this.redisClient.send('SADD', [this.getKey('dependency-wait'), jobId])

        for (const depId of dependencies) {
          const dependentKey = `${this.getJobKey(depId)}:dependents`
          await this.redisClient.send('SADD', [dependentKey, jobId])
        }

        for (const depId of dependencies) {
          const depJob = await this.getJob(depId)
          if (!depJob) {
            this.logger.warn(`Dependency job ${depId} does not exist for job ${jobId}`)
          }
          else if (!depJob.finishedOn || depJob.failedReason) {
            hasPendingDependency = true
            break
          }
        }

        if (!hasPendingDependency) {
          // All dependencies already succeeded — unblock atomically
          const processAt = delayMs > 0 ? timestamp + delayMs : 0
          await scriptLoader.execCommand(
            this.redisClient,
            'unblockDependent',
            [this.getKey('dependency-wait'), this.getKey('waiting'), this.getKey('delayed')],
            [jobId, processAt.toString(), opts.lifo ? '1' : '0'],
          )
        }
      }
      else if (enqueue) {
        if (delayMs > 0) {
          const processAt = timestamp + delayMs
          await this.redisClient.send('ZADD', [
            this.getKey('delayed'),
            processAt.toString(),
            jobId,
          ])
        }
        else {
          // FIFO uses RPUSH + LPOP; LIFO uses LPUSH + LPOP
          const pushCmd = opts.lifo ? 'LPUSH' : 'RPUSH'
          await this.redisClient.send(pushCmd, [this.getKey('waiting'), jobId])
        }
      }

      // Construct Job in memory without an extra HGETALL round-trip
      const job = new Job<T>(this, jobId)
      job.name = this.name
      job.data = data
      job.opts = opts
      job.delay = delayMs
      job.timestamp = timestamp
      job.dependencies = dependencies ? [...dependencies] : []

      this.events.emitJobAdded(jobId, this.name)
      if (this.metrics) {
        this.metrics.trackJobAdded()
      }
      if (enqueue && delayMs > 0 && !hasPendingDependency) {
        this.events.emitJobDelayed(jobId, delayMs)
      }

      return job
    }
    catch (err) {
      const error = toError(err)
      this.logger.error(`Error adding job to queue ${this.name}: ${error.message}`)
      this.events.emitError(error)
      throw error
    }
  }

  /**
   * Internal callback invoked by Worker when a job succeeds (for metrics & recurring cron/repeat jobs).
   */
  async onJobCompleted(job: Job<T>): Promise<void> {
    this.metrics?.trackJobCompleted()
    if (job.opts.repeat && this.cronScheduler) {
      await this.cronScheduler.scheduleNextOccurrence(job)
    }
  }

  /**
   * Internal callback invoked by Worker when a job terminates as failed.
   */
  async onJobFailed(_job: Job<T>): Promise<void> {
    this.metrics?.trackJobFailed()
  }

  /**
   * Process jobs with a handler function.
   */
  process(concurrency: number, handler: (job: Job<T>) => Promise<any>): void {
    if (this.closed) {
      throw new Error(`Cannot start processing on closed queue ${this.name}`)
    }

    if (this.horizontalScalingEnabled && this.workCoordinator) {
      this.logger.info(`Starting horizontal scaling for queue ${this.name}`)
      this.startHorizontalScaling(concurrency, handler).catch((err) => {
        const error = toError(err)
        this.logger.error(`Error starting horizontal scaling for queue ${this.name}: ${error.message}`)
        this.events.emitError(error)
      })
    }
    else {
      this.startWorker(concurrency, handler)
    }
  }

  private async startHorizontalScaling(concurrency: number, handler: (job: Job<T>) => Promise<any>): Promise<void> {
    await this.ensureReady()
    if (!this.leaderElection || !this.workCoordinator) {
      throw new Error('Horizontal scaling components not initialized')
    }

    if (this._horizontalScalingInterval) {
      clearInterval(this._horizontalScalingInterval)
      this._horizontalScalingInterval = null
    }

    await this.leaderElection.start()
    await this.workCoordinator.start()

    this.startWorker(concurrency, handler)

    const adjustWorkerInterval = setInterval(() => {
      if (!this.workCoordinator || !this.worker)
        return

      const targetWorkers = Math.max(1, this.workCoordinator.getWorkerCount())
      if (targetWorkers !== this.worker.concurrency) {
        this.worker.adjustConcurrency(targetWorkers)
        this.logger.info(`Adjusted worker concurrency to ${targetWorkers} for queue ${this.name}`)
      }
    }, 5000)

    if (typeof adjustWorkerInterval.unref === 'function') {
      adjustWorkerInterval.unref()
    }

    this._horizontalScalingInterval = adjustWorkerInterval
  }

  private startWorker(concurrency: number, handler: (job: Job<T>) => Promise<any>): void {
    if (this.worker) {
      void this.worker.stop()
      this.worker = null
    }

    this.worker = new Worker<T>(this, concurrency, handler)
    this.worker.start()
    this.logger.info(`Started worker for queue ${this.name} with concurrency ${concurrency}`)

    if (!this.cleanupService && (!this.horizontalScalingEnabled || this.isLeader())) {
      this.cleanupService = new CleanupService(this)
      this.cleanupService.start()
      this.logger.debug(`Cleanup service started for queue ${this.name}`)
    }
  }

  /**
   * Stop processing jobs and release owned resources cleanly.
   */
  async close(): Promise<void> {
    this.closed = true

    try {
      await this.initialization
    }
    catch {
      // Initialization failure already recorded; continue tearing down
    }

    if (this._horizontalScalingInterval) {
      clearInterval(this._horizontalScalingInterval)
      this._horizontalScalingInterval = null
    }

    const tasks: Promise<unknown>[] = []

    if (this.horizontalScalingEnabled) {
      if (this.leaderElection) {
        tasks.push(this.leaderElection.stop())
      }
      if (this.workCoordinator) {
        tasks.push(this.workCoordinator.stop())
      }
    }

    if (this.worker) {
      const worker = this.worker
      this.worker = null
      tasks.push(worker.stop())
    }

    if (this.cleanupService) {
      const cleanup = this.cleanupService
      this.cleanupService = null
      tasks.push(cleanup.stop())
    }

    if (this.metrics) {
      this.metrics.stop()
      this.metrics = null
    }

    if (this.stalledChecker) {
      const checker = this.stalledChecker
      this.stalledChecker = null
      tasks.push(checker.stop())
    }

    if (this.cronScheduler) {
      this.cronScheduler.stopAll()
    }

    const results = await Promise.allSettled(tasks)
    for (const r of results) {
      if (r.status === 'rejected') {
        this.logger.error(`Error during shutdown of queue ${this.name}: ${toError(r.reason).message}`)
      }
    }

    this.events.removeAllListeners()

    if (this.ownsRedisClient) {
      try {
        this.redisClient.close()
      }
      catch {
        // Ignore already-closed client errors
      }
    }

    this.logger.info(`Queue ${this.name} closed`)
  }

  getInstanceId(): string {
    return this.instanceId
  }

  async getClusterInfo(): Promise<Record<string, any> | null> {
    if (!this.horizontalScalingEnabled || !this.workCoordinator) {
      return null
    }

    try {
      return await this.workCoordinator.getInstanceStatistics()
    }
    catch (err) {
      this.logger.error(`Error getting cluster info: ${toError(err).message}`)
      return null
    }
  }

  isLeader(): boolean {
    if (!this.horizontalScalingEnabled || !this.leaderElection) {
      return true
    }
    return this.leaderElection.isCurrentLeader()
  }

  async getLeaderId(): Promise<string | null> {
    if (!this.horizontalScalingEnabled || !this.leaderElection) {
      return this.instanceId
    }
    return this.leaderElection.getCurrentLeader()
  }

  /**
   * Get a job by ID using a single HGETALL round-trip.
   */
  async getJob(jobId: string): Promise<Job<T> | null> {
    try {
      const jobKey = this.getJobKey(jobId)
      const raw = await this.redisClient.send('HGETALL', [jobKey])
      const jobObj = normalizeHash(raw)
      if (!jobObj) {
        return null
      }

      const job = new Job<T>(this, jobId)
      if (!job.hydrateFromHash(jobObj)) {
        return null
      }
      return job
    }
    catch (err) {
      this.logger.error(`Error getting job ${jobId} from queue ${this.name}: ${toError(err).message}`)
      return null
    }
  }

  /**
   * Pause the entire queue (uses dedicated `:meta:paused` flag key, never colliding with per-job paused list).
   */
  async pause(): Promise<void> {
    await this.ensureReady()
    await this.redisClient.set(this.getKey('meta:paused'), '1')
    this.logger.info(`Queue ${this.name} paused`)
  }

  /**
   * Resume the entire queue.
   */
  async resume(): Promise<void> {
    await this.ensureReady()
    await this.redisClient.del(this.getKey('meta:paused'))
    this.logger.info(`Queue ${this.name} resumed`)
  }

  /**
   * Check whether the queue is currently paused.
   */
  async isPaused(): Promise<boolean> {
    const exists = await this.redisClient.exists(this.getKey('meta:paused'))
    return Boolean(exists)
  }

  /**
   * Atomically remove a job from all state collections without WRONGTYPE errors.
   */
  async removeJob(jobId: string): Promise<void> {
    await this.ensureReady()
    const jobKey = this.getJobKey(jobId)
    const dependentKey = `${jobKey}:dependents`

    const dependents = await scriptLoader.execCommand(
      this.redisClient,
      'removeJob',
      [
        this.getKey('active'),
        this.getKey('waiting'),
        this.getKey('completed'),
        this.getKey('failed'),
        this.getKey('paused'),
        this.getKey('delayed'),
        this.getKey('dependency-wait'),
        jobKey,
        dependentKey,
        this.getKey('active-leases'),
      ],
      [jobId],
    ) as string[]

    if (Array.isArray(dependents) && dependents.length > 0) {
      for (const depJobId of dependents) {
        const dependentJob = await this.getJob(depJobId)
        if (!dependentJob || !dependentJob.dependencies?.length) {
          continue
        }

        let allRemainingSucceeded = true
        for (const dependencyId of dependentJob.dependencies) {
          if (dependencyId === jobId) continue
          const prereq = await this.getJob(dependencyId)
          if (prereq && (!prereq.finishedOn || prereq.failedReason)) {
            allRemainingSucceeded = false
            break
          }
        }

        if (allRemainingSucceeded) {
          const processAt = dependentJob.opts.delay && dependentJob.opts.delay > 0
            ? Date.now() + dependentJob.opts.delay
            : 0
          await scriptLoader.execCommand(
            this.redisClient,
            'unblockDependent',
            [this.getKey('dependency-wait'), this.getKey('waiting'), this.getKey('delayed')],
            [depJobId, processAt.toString(), dependentJob.opts.lifo ? '1' : '0'],
          )
        }
      }
    }

    this.events.emitJobRemoved(jobId)
    this.logger.debug(`Job ${jobId} removed from queue ${this.name}`)
  }

  async getMetrics(): Promise<any> {
    if (!this.metrics) {
      return null
    }
    return this.metrics.getMetrics()
  }

  /**
   * Get jobs by status with concurrent batch hydration.
   */
  async getJobs(status: JobStatus, start = 0, end = -1): Promise<Job<T>[]> {
    try {
      let jobIds: string[] = []

      if (status === 'delayed') {
        const jobs = await this.redisClient.send('ZRANGE', [
          this.getKey(status),
          start.toString(),
          end.toString(),
        ])
        jobIds = (jobs as string[]) || []
      }
      else {
        const jobs = await this.redisClient.send('LRANGE', [
          this.getKey(status),
          start.toString(),
          end.toString(),
        ])
        jobIds = (jobs as string[]) || []
      }

      if (jobIds.length === 0) return []

      // Hydrate in parallel chunks of 50 to minimize latency while bounding memory
      const result: Job<T>[] = []
      const chunkSize = 50
      for (let i = 0; i < jobIds.length; i += chunkSize) {
        const chunk = jobIds.slice(i, i + chunkSize)
        const hydrated = await Promise.all(chunk.map(id => this.getJob(id)))
        for (const job of hydrated) {
          if (job) result.push(job)
        }
      }

      return result
    }
    catch (err) {
      this.logger.error(`Error getting jobs with status ${status} from queue ${this.name}: ${toError(err).message}`)
      return []
    }
  }

  /**
   * Get job counts across all statuses in parallel.
   */
  async getJobCounts(): Promise<Record<JobStatus, number>> {
    try {
      const [waiting, active, completed, failed, delayed, pausedList, pausedFlag] = await Promise.all([
        this.redisClient.send('LLEN', [this.getKey('waiting')]),
        this.redisClient.send('LLEN', [this.getKey('active')]),
        this.redisClient.send('LLEN', [this.getKey('completed')]),
        this.redisClient.send('LLEN', [this.getKey('failed')]),
        this.redisClient.send('ZCARD', [this.getKey('delayed')]),
        this.redisClient.send('LLEN', [this.getKey('paused')]),
        this.redisClient.exists(this.getKey('meta:paused')),
      ])

      const pausedJobs = Number(pausedList) || 0
      return {
        waiting: Number(waiting) || 0,
        active: Number(active) || 0,
        completed: Number(completed) || 0,
        failed: Number(failed) || 0,
        delayed: Number(delayed) || 0,
        paused: pausedJobs > 0 ? pausedJobs : (pausedFlag ? 1 : 0),
      }
    }
    catch (err) {
      this.logger.error(`Error getting job counts for queue ${this.name}: ${toError(err).message}`)
      return {
        waiting: 0,
        active: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
        paused: 0,
      }
    }
  }

  /**
   * Clear all jobs from the queue using non-blocking SCAN + chunked UNLINK.
   */
  async empty(): Promise<void> {
    await this.ensureReady()
    const keys = await scanKeys(this.redisClient, `${this.keyPrefix}:*`)

    const chunkSize = 200
    for (let i = 0; i < keys.length; i += chunkSize) {
      const batch = keys.slice(i, i + chunkSize)
      try {
        await this.redisClient.send('UNLINK', batch)
      }
      catch {
        await this.redisClient.send('DEL', batch)
      }
    }

    this.logger.info(`Queue ${this.name} emptied`)
  }

  async ping(): Promise<boolean> {
    try {
      await this.ensureReady()
      const response = await this.redisClient.send('PING', [])
      return response === 'PONG'
    }
    catch (error) {
      this.logger.error(`Connection error: ${toError(error).message}`)
      return false
    }
  }

  getKey(name: string): string {
    return `${this.keyPrefix}:${name}`
  }

  getJobKey(jobId: string): string {
    return `${this.keyPrefix}:job:${jobId}`
  }

  /**
   * Check whether the queue is currently rate limited (read-only peek; does not consume a token).
   */
  async isRateLimited(key?: string, data?: T): Promise<{ limited: boolean, resetIn: number }> {
    if (!this.limiter) {
      return { limited: false, resetIn: 0 }
    }

    await this.ensureReady()

    const result: RateLimitResult = key
      ? await this.limiter.peekByKey(key)
      : await this.limiter.peek(data)

    return {
      limited: result.limited,
      resetIn: result.resetIn,
    }
  }

  /**
   * Process a job with a distributed lock scoped to this queue and aligned with its lease.
   */
  async processJobWithLock(jobId: string, handler: (job: Job<T>) => Promise<any>): Promise<any> {
    const job = await this.getJob(jobId)
    if (!job) return null

    if (!this.lock) {
      return handler(job)
    }

    const lockResource = `job:${jobId}`
    const duration = Number(job.opts.lease) > 0 ? Number(job.opts.lease) : this.stalledThreshold

    const token = await this.lock.acquire(lockResource, {
      duration,
      retries: 3,
      retryDelay: 100,
    })

    if (!token) {
      throw new LockContentionError(jobId)
    }

    try {
      this.logger.debug(`Processing job ${jobId} with distributed lock`)
      return await handler(job)
    }
    finally {
      await this.lock.release(lockResource, token).catch((err) => {
        this.logger.warn(`Failed to release lock for job ${jobId}: ${toError(err).message}`)
      })
    }
  }

  getLock(): DistributedLock | null {
    return this.lock
  }

  async scheduleCron(options: CronJobOptions): Promise<string> {
    await this.ensureReady()
    if (!this.cronScheduler) {
      throw new Error('Cron scheduler not initialized')
    }
    return this.cronScheduler.schedule(options)
  }

  async unscheduleCron(jobId: string): Promise<boolean> {
    await this.ensureReady()
    if (!this.cronScheduler) {
      throw new Error('Cron scheduler not initialized')
    }
    return this.cronScheduler.unschedule(jobId)
  }

  getDeadLetterQueue(): DeadLetterQueue<T> {
    if (!this.deadLetterQueue) {
      this.deadLetterQueue = new DeadLetterQueue<T>(this, this.defaultDeadLetterOptions)
    }
    return this.deadLetterQueue
  }

  getDefaultDeadLetterOptions(): DeadLetterQueueOptions | undefined {
    return this.defaultDeadLetterOptions
  }

  async moveToDeadLetter(jobId: string, reason: string): Promise<boolean> {
    const job = await this.getJob(jobId)
    if (!job) {
      return false
    }
    const dlq = this.getDeadLetterQueue()
    await dlq.moveToDeadLetter(job, reason)
    return true
  }

  async getDeadLetterJobs(start = 0, end = -1): Promise<Job<T>[]> {
    const dlq = this.getDeadLetterQueue()
    return dlq.getJobs(start, end)
  }

  async republishDeadLetterJob(jobId: string, options: { resetRetries?: boolean } = {}): Promise<Job<T> | null> {
    const dlq = this.getDeadLetterQueue()
    return dlq.republishJob(jobId, options)
  }

  async removeDeadLetterJob(jobId: string): Promise<boolean> {
    const dlq = this.getDeadLetterQueue()
    return dlq.removeJob(jobId)
  }

  async clearDeadLetterQueue(): Promise<void> {
    const dlq = this.getDeadLetterQueue()
    return dlq.clear()
  }

  /**
   * Atomically remove multiple jobs from the queue (also unblocking their dependents).
   */
  async bulkRemove(jobIds: string[]): Promise<number> {
    if (!jobIds.length) return 0
    await this.ensureReady()

    let removedCount = 0
    for (const jobId of jobIds) {
      const exists = await this.redisClient.exists(this.getJobKey(jobId))
      if (!exists) continue
      await this.removeJob(jobId)
      removedCount += 1
    }

    this.logger.debug(`Bulk removed ${removedCount} jobs from queue ${this.name}`)
    return removedCount
  }

  /**
   * Atomically pause multiple jobs (moves them from waiting/delayed into per-job paused list).
   */
  async bulkPause(jobIds: string[]): Promise<number> {
    if (!jobIds.length) return 0
    await this.ensureReady()

    let pausedCount = 0
    for (const jobId of jobIds) {
      const paused = await scriptLoader.execCommand(
        this.redisClient,
        'bulkPauseJob',
        [
          this.getKey('waiting'),
          this.getKey('delayed'),
          this.getKey('paused'),
          this.getJobKey(jobId),
        ],
        [jobId],
      )
      if (Number(paused) === 1) {
        pausedCount += 1
      }
    }

    this.logger.debug(`Bulk paused ${pausedCount} jobs in queue ${this.name}`)
    return pausedCount
  }

  /**
   * Atomically resume multiple paused jobs (restoring delayed score if still in the future).
   */
  async bulkResume(jobIds: string[]): Promise<number> {
    if (!jobIds.length) return 0
    await this.ensureReady()

    const now = Date.now().toString()
    let resumedCount = 0
    for (const jobId of jobIds) {
      const resumed = await scriptLoader.execCommand(
        this.redisClient,
        'bulkResumeJob',
        [
          this.getKey('paused'),
          this.getKey('waiting'),
          this.getKey('delayed'),
          this.getJobKey(jobId),
        ],
        [jobId, now],
      )
      if (Number(resumed) === 1) {
        resumedCount += 1
      }
    }

    this.logger.debug(`Bulk resumed ${resumedCount} jobs in queue ${this.name}`)
    return resumedCount
  }

  /**
   * Add a job class to the queue (serializing plain payload data for safe Redis round-trips).
   */
  async dispatchJob(job: JobContract, ...args: any[]): Promise<Job<any>> {
    const payload: Record<string, any> = {}
    for (const [key, value] of Object.entries(job)) {
      if (key === 'job' || key === 'middleware' || typeof value === 'function') continue
      payload[key] = value
    }

    const jobData = {
      class: job.constructor.name,
      method: 'handle',
      args,
      payload,
    }

    const uniqueId = job.uniqueId?.()
    const jobOptions: JobOptions = {
      delay: job.delay,
      attempts: job.tries,
      timeout: job.timeout,
      backoff: job.backoff,
      jobId: uniqueId,
      removeOnComplete: false,
      removeOnFail: false,
    }

    this.logger.debug(`Adding job ${job.constructor.name} to queue ${this.name}`)
    return this.add(jobData as T, jobOptions)
  }

  processJobs(concurrency = 1): void {
    this.process(concurrency, async (job) => {
      const dataTimeout = (job.data && typeof job.data === 'object') ? (job.data as any).payload?.timeout ?? (job.data as any).job?.timeout : undefined
      return this.jobProcessor.processWithTimeout(job, job.opts.timeout ?? dataTimeout)
    })

    this.logger.info(`Started processing jobs on queue ${this.name} with concurrency ${concurrency}`)
  }

  async addJobBatch(jobs: JobContract[], batchOptions?: {
    batchId?: string
    allowFailures?: boolean
  }): Promise<Job<any>[]> {
    const batchId = batchOptions?.batchId || `batch_${generateId()}`
    this.logger.info(`Adding job batch ${batchId} with ${jobs.length} jobs`)

    return Promise.all(jobs.map(async (job, index) => {
      const payload: Record<string, any> = {}
      for (const [key, value] of Object.entries(job)) {
        if (key === 'job' || key === 'middleware' || typeof value === 'function') continue
        payload[key] = value
      }

      const uniqueId = job.uniqueId?.()
      const jobData = {
        class: job.constructor.name,
        method: 'handle',
        args: [] as any[],
        payload,
        batchId,
        batchIndex: index,
      }

      return this.add(jobData as T, {
        delay: job.delay,
        attempts: job.tries,
        timeout: job.timeout,
        backoff: job.backoff,
        jobId: uniqueId ? `${batchId}_${uniqueId}` : undefined,
      })
    }))
  }

  /**
   * Retry a failed job (works for both standard jobs and job classes).
   */
  async retryJob(jobId: string, newArgs?: any[]): Promise<Job<any> | null> {
    const job = await this.getJob(jobId)
    if (!job) {
      this.logger.warn(`Job ${jobId} not found for retry`)
      return null
    }

    if (newArgs && this.isJobClass(job.data)) {
      const updatedData = { ...(job.data as Record<string, any>), args: newArgs }
      await this.redisClient.send('HSET', [this.getJobKey(jobId), 'data', JSON.stringify(updatedData)])
      job.data = updatedData as T
    }

    const retried = await job.retry()
    if (retried) {
      return job
    }

    // Fallback: re-enqueue preserving all job options before removing original
    const newJob = await this.add(job.data, {
      ...job.opts,
      jobId: undefined,
    })
    await job.remove()
    return newJob
  }

  async getFailedJobClasses(): Promise<Array<{
    job: Job<any>
    jobClass: string
    error: string
    failedAt: number
  }>> {
    const failedJobs = await this.getJobs('failed')
    return failedJobs
      .filter(job => this.isJobClass(job.data))
      .map(job => ({
        job,
        jobClass: (job.data as any).class,
        error: job.failedReason || 'Unknown error',
        failedAt: job.finishedOn || 0,
      }))
  }

  async getJobClassStats(): Promise<{
    byClass: Record<string, {
      total: number
      completed: number
      failed: number
      pending: number
    }>
    overall: {
      total: number
      completed: number
      failed: number
      pending: number
    }
  }> {
    const [waiting, active, delayed, paused, completed, failed] = await Promise.all([
      this.getJobs('waiting'),
      this.getJobs('active'),
      this.getJobs('delayed'),
      this.getJobs('paused'),
      this.getJobs('completed'),
      this.getJobs('failed'),
    ])

    const allJobs = [...waiting, ...active, ...delayed, ...paused, ...completed, ...failed]
    const jobClasses = allJobs.filter(job => this.isJobClass(job.data))

    const byClass: Record<string, { total: number, completed: number, failed: number, pending: number }> = {}
    let totalCompleted = 0
    let totalFailed = 0
    let totalPending = 0

    for (const job of jobClasses) {
      const className = (job.data as any).class
      if (!byClass[className]) {
        byClass[className] = { total: 0, completed: 0, failed: 0, pending: 0 }
      }

      byClass[className].total++
      if (job.finishedOn) {
        if (job.failedReason) {
          byClass[className].failed++
          totalFailed++
        }
        else {
          byClass[className].completed++
          totalCompleted++
        }
      }
      else {
        byClass[className].pending++
        totalPending++
      }
    }

    return {
      byClass,
      overall: {
        total: jobClasses.length,
        completed: totalCompleted,
        failed: totalFailed,
        pending: totalPending,
      },
    }
  }

  private isJobClass(data: any): boolean {
    return Boolean(
      data
      && typeof data === 'object'
      && typeof data.class === 'string'
      && typeof data.method === 'string'
      && (data.payload !== undefined || data.job !== undefined),
    )
  }

  async clearJobClasses(): Promise<void> {
    const [waiting, active, delayed, paused, completed, failed] = await Promise.all([
      this.getJobs('waiting'),
      this.getJobs('active'),
      this.getJobs('delayed'),
      this.getJobs('paused'),
      this.getJobs('completed'),
      this.getJobs('failed'),
    ])

    const allJobs = [...waiting, ...active, ...delayed, ...paused, ...completed, ...failed]
    const jobClassIds = allJobs
      .filter(job => this.isJobClass(job.data))
      .map(job => job.id)

    if (jobClassIds.length > 0) {
      await this.bulkRemove(jobClassIds)
      this.logger.info(`Cleared ${jobClassIds.length} job classes from queue ${this.name}`)
    }
  }
}
