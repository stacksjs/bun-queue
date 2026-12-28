import type { RedisClient } from 'bun'
import type { CronJobOptions } from './cron-scheduler'
import type { JobContract } from './job-base'
import type { JobProcessor } from './job-processor'
import type { MetricsData } from './metrics'
import type { HistoryOptions, HistoryPoint } from './metrics-history'
import type { RateLimitResult } from './rate-limiter'
import type { DeadLetterQueueOptions, JobOptions, JobStatus, LogLevel, QueueConfig, QueueHooks, QueueOverflowPolicy } from './types'
import type { InstanceInfo } from './work-coordinator'
import { CleanupService } from './cleanup'
import { scriptLoader } from './commands'
import { config } from './config'
import { CronScheduler } from './cron-scheduler'
import { DeadLetterQueue } from './dead-letter-queue'
import { DistributedLock } from './distributed-lock'
import { DatabaseRedisClient, MemoryRedisClient } from './drivers'
import { escapeGlob } from './drivers/glob'
import { JobCancelledError, LockContentionError } from './errors'
import { JobEvents } from './events'
import { Job } from './job'
import { createJobProcessor } from './job-processor'
import { LeaderElection } from './leader-election'
import { createLogger } from './logger'
import { Metrics } from './metrics'
import { MetricsHistory } from './metrics-history'
import { registerQueue, unregisterQueue } from './queue-registry'
import { RateLimiter } from './rate-limiter'
import { encodeEvent, eventsChannel } from './remote-events'
import { StalledJobChecker } from './stalled-checker'
import { NEGATIVE_PRIORITY_SCORE, priorityArg } from './priority'
import {
  generateId,
  getRedisClient,
  hasExternalClient,
  mergeOptions,
  normalizeHash,
  queueKeyPrefix,
  safeSerializeJobData,
  scanKeys,
  toError,
} from './utils'
import { WorkCoordinator } from './work-coordinator'
import { Worker } from './worker'

export function serializeJobContract(
  job: JobContract,
  args: any[] = [],
  extra: Record<string, any> = {},
): Record<string, any> {
  const payload: Record<string, any> = {}
  for (const [key, value] of Object.entries(job)) {
    if (key === 'job' || key === 'middleware' || typeof value === 'function') continue
    payload[key] = value
  }
  return {
    class: job.constructor.name,
    method: 'handle',
    args,
    payload,
    ...extra,
  }
}

/** First segment of every key a queue writes below its own prefix. */
const QUEUE_KEYS = new Set([
  'active',
  'active-leases',
  'batch',
  'batches',
  'bus-batch',
  'bus-batches',
  'completed',
  'coordinator',
  'cron',
  'dedup',
  'delayed',
  'delayed-priorities',
  'dependency-wait',
  'dlq',
  'failed',
  'job',
  'leader',
  'limit',
  'lock',
  'meta',
  'metrics',
  'paused',
  'prioritized',
  'priority',
  'priority-seq',
  'unique',
  'waiting',
])

/** Keys that describe how a queue runs rather than what it holds; `empty()` keeps them. */
const OPERATIONAL_KEYS = new Set(['coordinator', 'leader', 'lock', 'meta'])

/** Outcomes of the `addJob` script. */
const ADD_ID_TAKEN = 0
const ADD_DUPLICATE = 2
const ADD_QUEUE_FULL = 3

export class QueueFullError extends Error {
  readonly queueName: string
  readonly maxQueueSize: number
  constructor(queueName: string, maxQueueSize: number) {
    super(`Queue "${queueName}" is full (maxQueueSize=${maxQueueSize})`)
    this.name = 'QueueFullError'
    this.queueName = queueName
    this.maxQueueSize = maxQueueSize
  }
}

export class Queue<T = any> {
  name: string
  prefix: string
  redisClient: RedisClient
  keyPrefix: string
  events: JobEvents
  private readonly ownsRedisClient: boolean
  private readonly logLevel: LogLevel
  private readonly cleanupConfig: QueueConfig['cleanup']
  private readonly maxQueueSize: number
  private readonly overflowPolicy: QueueOverflowPolicy
  private readonly hooks?: QueueHooks<T>
  private worker: Worker<T> | null = null
  /** Jobs that workers of this queue instance are running, so cancelling one takes effect at once. */
  readonly runningJobs: Map<string, AbortController> = new Map()
  private metrics: Metrics | null = null
  private readonly history: MetricsHistory
  private readonly recordsHistory: boolean
  private cleanupService: CleanupService | null = null
  private stalledChecker: StalledJobChecker | null = null
  /** How long an active job may go without a heartbeat (ms); see `QueueConfig.stalledThreshold`. */
  readonly stalledThreshold: number
  protected readonly logger: ReturnType<typeof createLogger> = createLogger()
  private limiter: RateLimiter | null = null
  private defaultJobOptions: JobOptions | undefined
  private lock: DistributedLock | null = null
  private readonly cronScheduler: CronScheduler
  private deadLetterQueue: DeadLetterQueue<T> | null = null
  private defaultDeadLetterOptions: DeadLetterQueueOptions | undefined
  private leaderElection: LeaderElection | null = null
  private workCoordinator: WorkCoordinator | null = null
  private instanceId: string
  private horizontalScalingEnabled = false
  private initialization: Promise<void>
  private initializationError: Error | null = null
  private horizontalScalingStartPromise: Promise<void> | null = null
  private closed = false
  private registered = false
  private jobProcessor: JobProcessor
  private _horizontalScalingInterval: ReturnType<typeof setInterval> | null = null

  constructor(name: string, options?: QueueConfig) {
    this.name = name
    this.prefix = options?.prefix ?? config.prefix ?? 'queue'
    this.ownsRedisClient = !hasExternalClient(options)
    this.redisClient = getRedisClient(options)
    this.keyPrefix = queueKeyPrefix(name, options)
    this.logLevel = options?.logLevel ?? config.logLevel ?? 'info'
    this.events = new JobEvents(name, this.logLevel)
    const canPublish = !(this.redisClient instanceof MemoryRedisClient || this.redisClient instanceof DatabaseRedisClient)
    if (canPublish && (options?.publishEvents ?? config.publishEvents ?? true)) {
      this.events.publisher = (event, args) => this.publishEvent(event, args)
    }
    this.defaultJobOptions = options?.defaultJobOptions
    this.cleanupConfig = options?.cleanup ?? config.cleanup
    this.maxQueueSize = options?.maxQueueSize && Number.isFinite(options.maxQueueSize) && options.maxQueueSize > 0
      ? Math.floor(options.maxQueueSize)
      : 0
    this.overflowPolicy = options?.overflowPolicy ?? 'reject'
    this.hooks = options?.hooks
    this.instanceId = options?.horizontalScaling?.instanceId || generateId()

    this.logger.setLevel(this.logLevel)

    this.jobProcessor = createJobProcessor({
      logLevel: this.logLevel,
    })

    this.history = new MetricsHistory(this)
    this.recordsHistory = options?.metrics?.persistToRedis ?? config.metrics?.persistToRedis ?? true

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

  isClosed(): boolean {
    return this.closed
  }

  getHooks(): QueueHooks<T> | undefined {
    return this.hooks
  }

  /**
   * Wake the local worker immediately when new work is ready.
   */
  wakeWorker(): void {
    this.worker?.wake()
  }

  private publishEvent(event: string, args: unknown[]): void {
    const message = encodeEvent(event, args)
    if (!message || !this.redisClient.connected) return
    this.redisClient.publish(eventsChannel(this.keyPrefix), message).catch((err) => {
      this.logger.debug(`Could not publish ${event}: ${toError(err).message}`)
    })
  }

  /** List this queue for `listQueues()` once it is put to use. */
  private register(): void {
    if (this.registered) return
    this.registered = true
    registerQueue(this.redisClient, this.prefix, this.name, this.keyPrefix).catch((err) => {
      this.registered = false
      this.logger.debug(`Could not register queue ${this.name}: ${toError(err).message}`)
    })
  }

  private initializeHorizontalScaling(options: QueueConfig): void {
    const hsOptions = options.horizontalScaling || {}

    this.leaderElection = new LeaderElection(this.redisClient, {
      keyPrefix: `${this.keyPrefix}:leader`,
      instanceId: this.instanceId,
      heartbeatInterval: hsOptions.leaderElection?.heartbeatInterval,
      leaderTimeout: hsOptions.leaderElection?.leaderTimeout,
      onBecomeLeader: () => this.handleBecomeLeader(),
      onLeadershipLost: () => this.handleLeadershipLost(),
      onLeaderChanged: leaderId => this.handleLeaderChanged(leaderId),
    })

    this.workCoordinator = new WorkCoordinator(this.redisClient, {
      keyPrefix: hsOptions.workCoordination?.keyPrefix || `${this.keyPrefix}:coordinator`,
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
    this.events.emitLeaderElected(this.instanceId, this.leaderElection?.getCurrentTerm() ?? 0)
    if (!this.cleanupService && !this.closed && this.cleanupConfig?.enabled !== false) {
      this.cleanupService = new CleanupService(this, this.cleanupConfig)
      this.cleanupService.start()
    }
  }

  private handleLeadershipLost(): void {
    this.logger.info(`Instance ${this.instanceId} lost leadership for queue ${this.name}`)
    this.events.emitLeadershipLost(this.instanceId)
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
      this.initializationError = null
      await scriptLoader.load(this.redisClient)
      if (this.closed) return
      const adoptedPause = await scriptLoader.execCommand(
        this.redisClient,
        'adoptLegacyPause',
        [this.getKey('paused'), this.getKey('meta:paused')],
      )
      if (Number(adoptedPause) === 1) {
        this.logger.info(`Queue ${this.name} stays paused: carried over the pause flag of an older bun-queue`)
      }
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
    if (this.closed) throw new Error(`Queue ${this.name} is closed`)
    await this.initialization
    if (this.initializationError) {
      // Retry transient startup failures instead of permanently bricking the queue
      this.initialization = this.init()
      await this.initialization
      if (this.initializationError) throw this.initializationError
    }
    if (this.closed) throw new Error(`Queue ${this.name} is closed`)
  }

  /**
   * Add a job to the queue with atomic deduplication, rate limiting, native priority,
   * dependency tracking, and FIFO/LIFO ordering.
   */
  async add(data: T, options?: JobOptions): Promise<Job<T>> {
    return this.addInternal(data, options, true)
  }

  /**
   * High-throughput bulk enqueue of multiple jobs in parallel chunks.
   */
  async addBulk(items: Array<{ data: T, options?: JobOptions }>): Promise<Job<T>[]> {
    if (items.length === 0) return []
    await this.ensureReady()

    const results: Job<T>[] = []
    const chunkSize = 50
    for (let i = 0; i < items.length; i += chunkSize) {
      const chunk = items.slice(i, i + chunkSize)
      const batchJobs = await Promise.all(
        chunk.map(item => this.addInternal(item.data, item.options, true, false)),
      )
      results.push(...batchJobs)
    }
    this.wakeWorker()
    return results
  }

  /**
   * Store a job in Redis without enqueuing onto `waiting` or `delayed` (used by BatchProcessor
   * so normal queue workers do not double-process batch jobs).
   */
  async addBatchJob(data: T, options?: JobOptions): Promise<Job<T>> {
    return this.addInternal(data, options, false)
  }

  /**
   * Enqueue a job with a specific initial `attemptsMade` counter written atomically
   * before the job enters `:waiting` (used by DeadLetterQueue when `resetRetries: false`).
   */
  async addWithInitialAttempts(data: T, options: JobOptions | undefined, initialAttemptsMade: number): Promise<Job<T>> {
    return this.addInternal(data, options, true, true, Math.max(0, Math.floor(initialAttemptsMade)))
  }

  private async addInternal(
    data: T,
    options: JobOptions | undefined,
    enqueue: boolean,
    shouldWake = true,
    initialAttemptsMade = 0,
  ): Promise<Job<T>> {
    try {
      await this.ensureReady()
      this.register()

      const opts = mergeOptions(options, this.defaultJobOptions)

      if (enqueue && opts.repeat && !opts.repeat.key) {
        return await this.cronScheduler.scheduleRepeat(data, opts)
      }

      // Run optional onBeforeAdd hook (may inject traceparent/tracestate or metadata)
      if (this.hooks?.onBeforeAdd) {
        const trace = (opts.traceparent || opts.tracestate)
          ? { traceparent: opts.traceparent, tracestate: opts.tracestate }
          : {}
        await this.hooks.onBeforeAdd({ queue: this.name, data, options: opts, trace })
        if (trace.traceparent && !opts.traceparent) opts.traceparent = trace.traceparent
        if (trace.tracestate && !opts.tracestate) opts.tracestate = trace.tracestate
      }

      // Validate delay & serialize payload BEFORE consuming rate-limit tokens
      let delayMs = 0
      if (opts.delay !== undefined) {
        if (!Number.isFinite(opts.delay) || opts.delay < 0) {
          throw new Error('Job delay must be a non-negative finite number')
        }
        delayMs = opts.delay
      }

      const timestamp = Date.now()
      let expiresAt: number | undefined
      if (opts.expiresAt !== undefined) {
        if (!Number.isFinite(opts.expiresAt) || opts.expiresAt <= 0) {
          throw new Error('Job expiresAt must be a positive finite epoch timestamp')
        }
        expiresAt = Math.floor(opts.expiresAt)
      }
      else if (opts.ttl !== undefined) {
        if (!Number.isFinite(opts.ttl) || opts.ttl <= 0) {
          throw new Error('Job ttl must be a positive finite number in milliseconds')
        }
        expiresAt = timestamp + Math.floor(opts.ttl)
      }

      const serializedData = safeSerializeJobData(data)
      const jobId = opts.jobId || generateId()
      const jobKey = this.getJobKey(jobId)

      const dedup = opts.deduplication?.id ? opts.deduplication : undefined
      const dedupKey = this.getDedupKey(dedup?.id)
      const dedupTtlMs = dedup?.ttl !== undefined && Number.isFinite(dedup.ttl) && dedup.ttl > 0
        ? Math.floor(dedup.ttl)
        : 0

      // Avoid burning rate-limit tokens when an explicit duplicate jobId already exists
      if (opts.jobId) {
        const existing = await this.getJob(jobId)
        if (existing) {
          return existing
        }
      }

      // Check rate limit if configured; stagger overflow delay with jitter to prevent thundering herds
      if (this.limiter && enqueue) {
        const limiterResult = await this.limiter.check(data)
        if (limiterResult.limited) {
          const baseDelay = Math.max(limiterResult.resetIn, 1)
          const jitter = Math.floor(Math.random() * Math.min(250, Math.max(10, Math.floor(baseDelay * 0.2))))
          const rateDelay = baseDelay + jitter
          this.logger.warn(`Rate limit exceeded, delaying job by ${rateDelay}ms`)
          delayMs = Math.max(delayMs, rateDelay)
          opts.delay = delayMs
        }
      }

      const dependencies = opts.dependsOn
        ? (Array.isArray(opts.dependsOn) ? opts.dependsOn : [opts.dependsOn])
        : undefined

      const serializedOpts = JSON.stringify(opts)
      const priority = priorityArg(opts.priority)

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
        String(initialAttemptsMade),
        'stalledCount',
        '0',
        'progress',
        '0',
      ]
      if (priority) {
        fields.push('priority', priority)
      }
      if (dependencies && dependencies.length > 0) {
        fields.push('dependencies', JSON.stringify(dependencies))
      }
      if (expiresAt !== undefined) {
        fields.push('expiresAt', String(expiresAt))
      }
      if (opts.traceparent) {
        fields.push('traceparent', opts.traceparent)
      }
      if (opts.tracestate) {
        fields.push('tracestate', opts.tracestate)
      }
      if (dedup) {
        fields.push(dedupTtlMs > 0 ? 'dedupWindowKey' : 'dedupKey', dedupKey)
      }
      const uniqueKey = (data as Record<string, any> | null | undefined)?._uniqueKey
      if (typeof uniqueKey === 'string' && uniqueKey) {
        fields.push('uniqueKey', uniqueKey)
      }

      const hasDeps = Boolean(enqueue && dependencies && dependencies.length > 0)
      let mode: 'wait' | 'lifo' | 'delay' | 'priority' | 'dep' = 'dep'
      let processAt = 0

      if (enqueue && !hasDeps) {
        if (delayMs > 0) {
          mode = 'delay'
          processAt = timestamp + delayMs
        }
        else if (priority) {
          mode = 'priority'
        }
        else if (opts.lifo) {
          mode = 'lifo'
        }
        else {
          mode = 'wait'
        }
      }

      const enqueueJob = async (): Promise<[number, string?]> => scriptLoader.execCommand(
        this.redisClient,
        'addJob',
        [
          jobKey,
          this.getKey('waiting'),
          this.getKey('delayed'),
          this.getKey('prioritized'),
          this.getKey('delayed-priorities'),
          dedupKey,
          this.getKey('priority-seq'),
        ],
        [
          jobId,
          mode,
          processAt.toString(),
          priority,
          dedup ? String(dedupTtlMs) : '',
          dedup?.extend ? '1' : '0',
          enqueue ? String(this.maxQueueSize) : '0',
          this.overflowPolicy,
          ...fields,
        ],
      )

      let [outcome, relatedId] = await enqueueJob()

      if (Number(outcome) === ADD_DUPLICATE) {
        let holder = await this.getJob(String(relatedId))
        if ((!holder || holder.finishedOn) && await this.releaseAbandonedDedupKey(dedupKey, String(relatedId))) {
          [outcome, relatedId] = await enqueueJob()
          holder = Number(outcome) === ADD_DUPLICATE ? await this.getJob(String(relatedId)) : null
        }
        if (Number(outcome) === ADD_DUPLICATE) {
          return this.resolveDuplicate(String(relatedId), holder, data, opts, delayMs)
        }
      }

      if (Number(outcome) === ADD_QUEUE_FULL) {
        throw new QueueFullError(this.name, this.maxQueueSize)
      }

      if (Number(outcome) === ADD_ID_TAKEN) {
        const existing = await this.getJob(jobId)
        if (existing) {
          return existing
        }
        throw new Error(`Job ${jobId} already exists`)
      }

      if (relatedId) {
        await this.discardPoppedJob(String(relatedId))
      }

      // Register pending-deps & dependents BEFORE checking completion to eliminate lost-wakeup races
      let hasPendingDependency = false
      let failedDep: { id: string, reason: string } | null = null
      const onDepFail = opts.onDependencyFail ?? 'wait'

      if (hasDeps && dependencies) {
        const uniqueDeps = Array.from(new Set(dependencies))
        const pendingKey = `${jobKey}:pending-deps`
        await this.redisClient.send('SADD', [this.getKey('dependency-wait'), jobId])
        await this.redisClient.send('SADD', [pendingKey, ...uniqueDeps])

        for (const depId of uniqueDeps) {
          const dependentKey = `${this.getJobKey(depId)}:dependents`
          await this.redisClient.send('SADD', [dependentKey, jobId])
        }

        const resolvedDeps: string[] = []
        for (const depId of uniqueDeps) {
          const depJob = await this.getJob(depId)
          if (!depJob) {
            // Missing/removed prerequisite stays unresolved (never falsely unblocks dependents)
            this.logger.warn(`Dependency job ${depId} does not exist for job ${jobId}`)
          }
          else if (depJob.finishedOn && depJob.failedReason) {
            if (onDepFail === 'ignore') {
              resolvedDeps.push(depId)
            }
            else if (onDepFail === 'fail') {
              failedDep = { id: depId, reason: depJob.failedReason }
              break
            }
          }
          else if (depJob.finishedOn) {
            resolvedDeps.push(depId)
          }
        }

        if (resolvedDeps.length > 0 && !failedDep) {
          await this.redisClient.send('SREM', [pendingKey, ...resolvedDeps])
          for (const depId of resolvedDeps) {
            await this.redisClient.send('SREM', [`${this.getJobKey(depId)}:dependents`, jobId]).catch(() => {})
          }
        }

        const remainingPending = failedDep ? 1 : Number(await this.redisClient.send('SCARD', [pendingKey]))
        hasPendingDependency = remainingPending > 0
        if (!hasPendingDependency && !failedDep) {
          // All dependencies already resolved — unblock atomically (preserving priority)
          processAt = delayMs > 0 ? timestamp + delayMs : 0
          await scriptLoader.execCommand(
            this.redisClient,
            'unblockDependent',
            [
              this.getKey('dependency-wait'),
              this.getKey('waiting'),
              this.getKey('delayed'),
              this.getKey('prioritized'),
              this.getKey('delayed-priorities'),
              this.getKey('priority-seq'),
            ],
            [jobId, processAt.toString(), opts.lifo ? '1' : '0', priority],
          )
        }
      }

      // Construct Job in memory without an extra HGETALL round-trip
      const job = new Job<T>(this, jobId)
      job.name = this.name
      job.data = data
      job.opts = opts
      job.delay = delayMs
      job.timestamp = timestamp
      job.attemptsMade = initialAttemptsMade
      job.dependencies = dependencies ? [...dependencies] : []
      job.expiresAt = expiresAt
      job.traceparent = opts.traceparent
      job.tracestate = opts.tracestate
      job.dedupKey = dedup && dedupTtlMs === 0 ? dedupKey : undefined

      this.events.emitJobAdded(jobId, this.name)
      if (this.metrics) {
        this.metrics.trackJobAdded()
      }

      // Immediately cascade-fail if a dependency had already failed and onDependencyFail === 'fail'
      if (failedDep) {
        const removed = Number(await this.redisClient.send('SREM', [this.getKey('dependency-wait'), jobId]))
        if (removed > 0) {
          await job.moveToFailed(new Error(`Dependency ${failedDep.id} failed: ${failedDep.reason}`))
        }
      }
      else {
        if (enqueue && delayMs > 0 && !hasPendingDependency) {
          this.events.emitJobDelayed(jobId, delayMs)
        }
        if (shouldWake && enqueue && delayMs === 0 && !hasPendingDependency) {
          this.wakeWorker()
        }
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

  private getDedupKey(id = ''): string {
    return this.getKey(`dedup:${id}`)
  }

  /**
   * Free a dedup id whose job ended without releasing it (the process died in between, or an
   * older bun-queue removed the job). Ids held for a time window expire on their own.
   */
  private async releaseAbandonedDedupKey(dedupKey: string, holderId: string): Promise<boolean> {
    if (Number(await this.redisClient.send('PTTL', [dedupKey])) !== -1) return false
    return Number(await scriptLoader.execCommand(this.redisClient, 'lockRelease', [dedupKey], [holderId])) === 1
  }

  private async resolveDuplicate(
    holderId: string,
    holder: Job<T> | null,
    data: T,
    opts: JobOptions,
    delayMs: number,
  ): Promise<Job<T>> {
    if (!holder) {
      // The time window outlives a job that already finished and was removed
      const suppressed = new Job<T>(this, holderId)
      suppressed.name = this.name
      suppressed.data = data
      suppressed.opts = opts
      suppressed.timestamp = Date.now()
      suppressed.deduplicated = true
      return suppressed
    }

    if (opts.deduplication?.replace) {
      await holder.updateData(data)
      if (delayMs > 0) {
        await this.redisClient.send('ZADD', [this.getKey('delayed'), 'XX', String(Date.now() + delayMs), holderId])
      }
    }
    holder.deduplicated = true
    return holder
  }

  /**
   * Free the deduplication id and unique lock of a finished job. Runs before anyone hears that
   * the job finished, so that adding the next one right away works.
   */
  async releaseHeldIds(job: Job<T>): Promise<void> {
    const { _uniqueKey, _uniqueToken } = (job.data ?? {}) as Record<string, unknown>
    const held = [[job.dedupKey, job.id], [_uniqueKey, _uniqueToken]]
      .filter((pair): pair is [string, string] => pair.every(value => typeof value === 'string' && value !== ''))
    await Promise.all(held.map(([key, token]) =>
      scriptLoader.execCommand(this.redisClient, 'lockRelease', [key], [token]).catch((err) => {
        this.logger.warn(`Could not release ${key} held by job ${job.id}: ${toError(err).message}`)
      }),
    ))
  }

  private async recordBusBatchIfPresent(job: Job<T>, failed: boolean): Promise<void> {
    const data = job.data as Record<string, any> | null | undefined
    if (!data || typeof data !== 'object') return
    const batchKey = typeof data.batchKey === 'string' ? data.batchKey : ''
    if (!batchKey) return

    const res = await scriptLoader.execCommand(
      this.redisClient,
      'busBatchRecordOutcome',
      [
        batchKey,
        `${batchKey}:failed`,
        `${batchKey}:pending-queue`,
        `${batchKey}:recorded`,
      ],
      [job.id, failed ? '1' : '0', String(Date.now())],
    ).catch(() => null) as any[] | null

    const nextSpecRaw = Array.isArray(res) && Number(res[0]) === 1 && typeof res[6] === 'string' ? res[6] : ''
    if (!nextSpecRaw) return

    try {
      const spec = JSON.parse(nextSpecRaw) as { connection?: string, queue: string, data: any, opts?: JobOptions }
      if (spec.queue === this.name) {
        await this.add(spec.data, spec.opts)
      }
      else {
        const { getQueueManager } = await import('./queue-manager')
        const targetQueue = getQueueManager().connection(spec.connection).queue(spec.queue)
        await targetQueue.ensureReady()
        await targetQueue.add(spec.data, spec.opts)
      }
    }
    catch (err) {
      this.logger.warn(`Failed to dispatch next batch concurrency wave for job ${job.id}: ${toError(err).message}`)
    }
  }

  private async dispatchChainContinuationIfPresent(job: Job<T>): Promise<void> {
    const data = job.data as Record<string, any> | null | undefined
    if (!data || typeof data !== 'object' || !data._chainNext) return
    const nextSpec = data._chainNext as { connection?: string, queue: string, data: any, opts?: JobOptions }
    if (!nextSpec || typeof nextSpec.queue !== 'string') return

    try {
      if (nextSpec.queue === this.name) {
        await this.add(nextSpec.data, nextSpec.opts)
      }
      else {
        const { getQueueManager } = await import('./queue-manager')
        const targetQueue = getQueueManager().connection(nextSpec.connection).queue(nextSpec.queue)
        await targetQueue.ensureReady()
        await targetQueue.add(nextSpec.data, nextSpec.opts)
      }
    }
    catch (err) {
      this.logger.warn(`Failed to dispatch cross-queue chain continuation after job ${job.id}: ${toError(err).message}`)
    }
  }

  /** Count a job that just finished, by a worker or by hand, in the metrics history. */
  recordFinished(job: Job<T>, outcome: 'completed' | 'failed'): void {
    if (!this.recordsHistory) return
    const finishedAt = job.finishedOn ?? Date.now()
    this.history.record(outcome, finishedAt, job.processedOn ? finishedAt - job.processedOn : undefined)
  }

  /**
   * How many jobs finished in each interval up to now, oldest first, in all processes. Other
   * processes report theirs with a few seconds of delay.
   *
   * @example
   * // The last hour, minute by minute
   * await queue.getMetricsHistory({ range: 3_600_000, interval: 60_000 })
   */
  async getMetricsHistory(options: HistoryOptions): Promise<HistoryPoint[]> {
    await this.initialization
    return this.history.read(options)
  }

  /**
   * Internal callback invoked by Worker when a job succeeds (for metrics,
   * cross-process Bus.batch tracking, cross-queue chains, and recurring cron/repeat jobs).
   */
  async onJobCompleted(job: Job<T>): Promise<void> {
    const durationMs = (job.finishedOn && job.processedOn) ? Math.max(0, job.finishedOn - job.processedOn) : undefined
    const waitMs = (job.processedOn && job.timestamp) ? Math.max(0, job.processedOn - job.timestamp) : undefined
    this.metrics?.trackJobCompleted(durationMs, waitMs)
    await this.recordBusBatchIfPresent(job, false)
    await this.dispatchChainContinuationIfPresent(job)
    await this.advanceRecurringJob(job, false)
  }

  /**
   * Internal callback invoked by Worker when a job terminates as failed.
   */
  async onJobFailed(job: Job<T>): Promise<void> {
    const durationMs = (job.finishedOn && job.processedOn) ? Math.max(0, job.finishedOn - job.processedOn) : undefined
    this.metrics?.trackJobFailed(durationMs)
    await this.recordBusBatchIfPresent(job, true)
    // Keep recurring cron/repeat schedules alive even after a single terminal failure
    await this.advanceRecurringJob(job, true)
  }

  /**
   * Internal callback invoked by workers right before a claimed job's handler runs.
   */
  async onJobStarted(job: Job<T>): Promise<void> {
    if (!job.opts.repeat) return
    await this.cronScheduler.onRunStarted(job).catch((err) => {
      this.logger.warn(`Failed to record the start of recurring job ${job.id}: ${toError(err).message}`)
    })
  }

  /** A failure here never affects the finished job: the stalled job checker restores the schedule. */
  private async advanceRecurringJob(job: Job<T>, failed: boolean): Promise<void> {
    if (!job.opts.repeat) return
    await this.cronScheduler.scheduleNextOccurrence(job, failed).catch((err) => {
      this.logger.warn(`Failed to schedule the run after recurring job ${job.id}: ${toError(err).message}`)
    })
  }

  /**
   * Cancel a pending or actively running job.
   * - If active locally, immediately aborts its `AbortSignal`.
   * - If active on another process, marks `cancelled=1` in Redis so its next heartbeat aborts it.
   * - If queued (waiting, prioritized, delayed, paused, or dependency-wait), removes it from the queue
   *   and transitions it to failed with `JobCancelledError`.
   */
  async cancelJob(jobId: string, reason = 'Job cancelled'): Promise<boolean> {
    await this.ensureReady()
    const job = await this.getJob(jobId)
    if (!job) return false

    const state = await job.getState()
    if (state === 'completed' || state === 'failed' || state === 'unknown') {
      return false
    }

    const jobKey = this.getJobKey(jobId)
    await this.redisClient.send('HSET', [jobKey, 'cancelled', '1', 'cancelReason', reason])

    if (state === 'active') {
      this.runningJobs.get(jobId)?.abort(new JobCancelledError(reason))
      return true
    }

    await Promise.all([
      this.redisClient.send('LREM', [this.getKey('waiting'), '0', jobId]),
      this.redisClient.send('LREM', [this.getKey('paused'), '0', jobId]),
      this.redisClient.send('ZREM', [this.getKey('prioritized'), jobId]),
      this.redisClient.send('ZREM', [this.getKey('delayed'), jobId]),
      this.redisClient.send('SREM', [this.getKey('dependency-wait'), jobId]),
      this.redisClient.send('HDEL', [this.getKey('delayed-priorities'), jobId]),
    ])

    await job.moveToFailed(new JobCancelledError(reason))
    await this.onJobFailed(job)
    return true
  }

  /**
   * Hydrate multiple jobs by ID in bounded parallel chunks, preserving positional alignment
   * (returning `null` for missing IDs).
   */
  async getJobsBatch(jobIds: string[]): Promise<Array<Job<T> | null>> {
    if (jobIds.length === 0) return []
    const out: Array<Job<T> | null> = new Array(jobIds.length).fill(null)
    const chunkSize = 50
    for (let i = 0; i < jobIds.length; i += chunkSize) {
      const slice = jobIds.slice(i, i + chunkSize)
      const hydrated = await Promise.all(slice.map(id => this.getJob(id)))
      for (let j = 0; j < hydrated.length; j++) {
        out[i + j] = hydrated[j]
      }
    }
    return out
  }

  /**
   * Process jobs with a handler function.
   */
  process(concurrency: number, handler: (job: Job<T>, signal?: AbortSignal) => Promise<any>): void {
    if (this.closed) {
      throw new Error(`Cannot start processing on closed queue ${this.name}`)
    }

    if (this.horizontalScalingEnabled && this.workCoordinator) {
      this.logger.info(`Starting horizontal scaling for queue ${this.name}`)
      const startPromise = this.startHorizontalScaling(concurrency, handler).catch((err) => {
        const error = toError(err)
        this.logger.error(`Error starting horizontal scaling for queue ${this.name}: ${error.message}`)
        this.events.emitError(error)
      })
      this.horizontalScalingStartPromise = startPromise
    }
    else {
      this.startWorker(concurrency, handler)
    }
  }

  private async startHorizontalScaling(
    concurrency: number,
    handler: (job: Job<T>, signal?: AbortSignal) => Promise<any>,
  ): Promise<void> {
    await this.ensureReady()
    if (this.closed) return
    if (!this.leaderElection || !this.workCoordinator) {
      throw new Error('Horizontal scaling components not initialized')
    }

    if (this._horizontalScalingInterval) {
      clearInterval(this._horizontalScalingInterval)
      this._horizontalScalingInterval = null
    }

    await this.leaderElection.start()
    if (this.closed) {
      await this.leaderElection.stop().catch(() => {})
      return
    }

    await this.workCoordinator.start()
    if (this.closed) {
      await this.workCoordinator.stop().catch(() => {})
      await this.leaderElection.stop().catch(() => {})
      return
    }

    this.startWorker(concurrency, handler)

    const adjustWorkerInterval = setInterval(() => {
      if (this.closed || !this.workCoordinator || !this.worker)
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

  private startWorker(
    concurrency: number,
    handler: (job: Job<T>, signal?: AbortSignal) => Promise<any>,
  ): void {
    if (this.closed) return
    const prevWorker = this.worker
    this.register()
    const nextWorker = new Worker<T>(this, concurrency, handler)
    this.worker = nextWorker

    const begin = (): void => {
      if (this.closed || this.worker !== nextWorker) return
      nextWorker.start()
      this.logger.info(`Started worker for queue ${this.name} with concurrency ${concurrency}`)
      this.startCleanup()
    }

    if (prevWorker) {
      // Wait for previous worker to stop cleanly before starting replacement (prevents overlapping workers)
      void prevWorker.stop().finally(begin)
    }
    else {
      begin()
    }
  }

  /**
   * Remove old finished jobs from time to time. Workers call this when they start.
   */
  startCleanup(): void {
    if (this.closed || this.cleanupService || this.cleanupConfig?.enabled === false) return
    if (this.horizontalScalingEnabled && !this.isLeader()) return
    this.cleanupService = new CleanupService(this, this.cleanupConfig)
    this.cleanupService.start()
    this.logger.debug(`Cleanup service started for queue ${this.name}`)
  }

  /**
   * Stop processing jobs and release owned resources cleanly.
   */
  async close(options?: { timeout?: number }): Promise<void> {
    this.closed = true
    const shutdownTimeout = options?.timeout ?? 10000

    try {
      await this.initialization
    }
    catch {
      // Initialization failure already recorded; continue tearing down
    }

    if (this.horizontalScalingStartPromise) {
      await this.horizontalScalingStartPromise.catch(() => {})
      this.horizontalScalingStartPromise = null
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
      tasks.push(worker.stop(shutdownTimeout))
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

    const results = await Promise.allSettled(tasks)
    for (const r of results) {
      if (r.status === 'rejected') {
        this.logger.error(`Error during shutdown of queue ${this.name}: ${toError(r.reason).message}`)
      }
    }

    await this.history.flush()
    this.events.emitQueueClosed(this.name)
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

  async getClusterInfo(): Promise<Record<string, InstanceInfo> | null> {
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
   * Returns `null` only when the job hash does not exist; propagates Redis/transport errors.
   */
  async getJob(jobId: string): Promise<Job<T> | null> {
    await this.initialization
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
      throw err
    }
  }

  /**
   * Pause the entire queue (uses dedicated `:meta:paused` flag key).
   * Optionally waits for active jobs to finish before resolving.
   */
  async pause(options?: { waitForActive?: boolean, timeout?: number }): Promise<void> {
    await this.ensureReady()
    await this.redisClient.set(this.getKey('meta:paused'), '1')
    this.events.emitQueuePaused(this.name)
    this.logger.info(`Queue ${this.name} paused`)

    if (options?.waitForActive) {
      const deadline = Date.now() + (options.timeout ?? 30000)
      while (Date.now() < deadline) {
        const activeCount = Number(await this.redisClient.send('LLEN', [this.getKey('active')])) || 0
        if (activeCount === 0) break
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
  }

  /**
   * Resume the entire queue and immediately wake any local worker.
   */
  async resume(): Promise<void> {
    await this.ensureReady()
    await this.redisClient.del(this.getKey('meta:paused'))
    this.events.emitQueueResumed(this.name)
    this.wakeWorker()
    this.logger.info(`Queue ${this.name} resumed`)
  }

  /**
   * Check whether the queue is currently paused.
   */
  async isPaused(): Promise<boolean> {
    await this.initialization
    const exists = await this.redisClient.exists(this.getKey('meta:paused'))
    return Boolean(exists)
  }

  /**
   * The dedup key and unique lock a job may still hold, or same-slot placeholders for none.
   */
  private async getHeldKeys(jobId: string): Promise<[string, string]> {
    const [dedupKey, dedupWindowKey, uniqueKey, finishedOn] = await this.redisClient.send('HMGET', [
      this.getJobKey(jobId),
      'dedupKey',
      'dedupWindowKey',
      'uniqueKey',
      'finishedOn',
    ]) as Array<string | null>
    // A dedup window keeps throttling after its job finished, so only an unfinished job gives it back
    const heldDedupKey = dedupKey || (finishedOn ? null : dedupWindowKey)
    return [heldDedupKey || this.getDedupKey(), uniqueKey || this.getKey('unique:')]
  }

  /**
   * Delete a pending job that a script already popped from its state collection.
   */
  private async discardPoppedJob(jobId: string): Promise<void> {
    const jobKey = this.getJobKey(jobId)
    await scriptLoader.execCommand(
      this.redisClient,
      'discardJob',
      [
        jobKey,
        `${jobKey}:dependents`,
        `${jobKey}:logs`,
        `${jobKey}:pending-deps`,
        this.getKey('delayed-priorities'),
        ...await this.getHeldKeys(jobId),
      ],
      [jobId],
    )
    this.events.emitJobRemoved(jobId)
  }

  /**
   * Atomically remove a job from all state collections without WRONGTYPE errors.
   * Does NOT falsely unblock dependents as if the removed prerequisite succeeded.
   * With `unlessActive`, a running job is left alone. Returns whether the job was removed.
   */
  async removeJob(jobId: string, options?: { unlessActive?: boolean }): Promise<boolean> {
    await this.ensureReady()
    const jobKey = this.getJobKey(jobId)
    const dependentKey = `${jobKey}:dependents`
    const logsKey = `${jobKey}:logs`
    const pendingDepsKey = `${jobKey}:pending-deps`

    const [heldKeys, rawDeps] = await Promise.all([
      this.getHeldKeys(jobId),
      this.redisClient.send('HGET', [jobKey, 'dependencies']),
    ])

    const removed = await scriptLoader.execCommand(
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
        this.getKey('prioritized'),
        logsKey,
        pendingDepsKey,
        this.getKey('delayed-priorities'),
        ...heldKeys,
      ],
      [jobId, options?.unlessActive ? '1' : '0'],
    )
    if (!Array.isArray(removed)) return false

    // Clean this job out of its prerequisites' :dependents sets so they never leak
    try {
      if (typeof rawDeps === 'string' && rawDeps.length > 2) {
        const parsedDeps = JSON.parse(rawDeps)
        if (Array.isArray(parsedDeps)) {
          await Promise.all(
            parsedDeps.map(depId =>
              this.redisClient.send('SREM', [`${this.getJobKey(String(depId))}:dependents`, jobId]).catch(() => {}),
            ),
          )
        }
      }
    }
    catch {
      // ignore malformed dependencies JSON during removal
    }

    this.events.emitJobRemoved(jobId)
    this.logger.debug(`Job ${jobId} removed from queue ${this.name}`)
    return true
  }

  async getMetrics(): Promise<MetricsData | null> {
    if (!this.metrics) {
      return null
    }
    return this.metrics.getMetrics()
  }

  getMetricsCollector(): Metrics | null {
    return this.metrics
  }

  /**
   * Get jobs by status with concurrent batch hydration.
   * For `'waiting'`, merges prioritized jobs (highest priority first) ahead of standard FIFO waiting jobs.
   */
  async getJobs(status: JobStatus, start = 0, end = -1): Promise<Job<T>[]> {
    await this.initialization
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
      else if (status === 'waiting') {
        // In the order they will run: jobs with a negative priority come last
        const prioritizedKey = this.getKey('prioritized')
        const waitingKey = this.getKey('waiting')
        const [prioritized, waiting, first] = (await Promise.all([
          this.redisClient.send('ZCARD', [prioritizedKey]),
          this.redisClient.send('LLEN', [waitingKey]),
          this.redisClient.send('ZCOUNT', [prioritizedKey, '-inf', String(NEGATIVE_PRIORITY_SCORE - 1)]),
        ])).map(count => Number(count) || 0)
        const total = prioritized + waiting
        const from = start < 0 ? Math.max(0, total + start) : start
        const to = end < 0 ? total + end : Math.min(total - 1, end)
        const segments: Array<[command: string, key: string, offset: number, length: number]> = [
          ['ZRANGE', prioritizedKey, 0, first],
          ['LRANGE', waitingKey, 0, waiting],
          ['ZRANGE', prioritizedKey, first, prioritized - first],
        ]
        const parts: Promise<string[]>[] = []
        let position = 0
        for (const [command, key, offset, length] of segments) {
          const low = Math.max(from, position)
          const high = Math.min(to, position + length - 1)
          if (low <= high) {
            parts.push(this.redisClient.send(command, [key, String(low - position + offset), String(high - position + offset)]) as Promise<string[]>)
          }
          position += length
        }
        jobIds = (await Promise.all(parts)).flat()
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
      throw err
    }
  }

  /**
   * Get job counts across all statuses in parallel.
   * `waiting` includes both prioritized and standard waiting jobs; `paused` reflects actual paused jobs
   * (use `isPaused()` to check the queue-level pause flag).
   */
  async getJobCounts(): Promise<Record<JobStatus, number>> {
    await this.initialization
    try {
      const [waiting, prioritized, active, completed, failed, delayed, pausedList] = await Promise.all([
        this.redisClient.send('LLEN', [this.getKey('waiting')]),
        this.redisClient.send('ZCARD', [this.getKey('prioritized')]),
        this.redisClient.send('LLEN', [this.getKey('active')]),
        this.redisClient.send('LLEN', [this.getKey('completed')]),
        this.redisClient.send('LLEN', [this.getKey('failed')]),
        this.redisClient.send('ZCARD', [this.getKey('delayed')]),
        this.redisClient.send('LLEN', [this.getKey('paused')]),
      ])

      return {
        waiting: (Number(waiting) || 0) + (Number(prioritized) || 0),
        active: Number(active) || 0,
        completed: Number(completed) || 0,
        failed: Number(failed) || 0,
        delayed: Number(delayed) || 0,
        paused: Number(pausedList) || 0,
      }
    }
    catch (err) {
      this.logger.error(`Error getting job counts for queue ${this.name}: ${toError(err).message}`)
      throw err
    }
  }

  /**
   * Atomically remove pending (waiting, prioritized, and optionally delayed) jobs in bounded
   * batches without deleting active jobs' hashes or orphaning concurrently enqueued jobs.
   */
  async drain(includeDelayed = true): Promise<void> {
    await this.ensureReady()
    const batchSize = 200
    while (true) {
      const popped = await scriptLoader.execCommand(
        this.redisClient,
        'drainBatch',
        [this.getKey('waiting'), this.getKey('prioritized'), this.getKey('delayed')],
        [String(batchSize), includeDelayed ? '1' : '0'],
      ) as string[]

      if (!Array.isArray(popped) || popped.length === 0) break

      const chunkSize = 50
      for (let i = 0; i < popped.length; i += chunkSize) {
        await Promise.all(popped.slice(i, i + chunkSize).map(id => this.discardPoppedJob(id)))
      }
      if (popped.length < batchSize) break
    }
    // Draining drops pending jobs, not schedules: give each one its upcoming run back
    if (includeDelayed) await this.cronScheduler.reconcile()
    this.events.emitQueueDrained(this.name)
    this.logger.info(`Queue ${this.name} drained`)
  }

  /**
   * Remove the jobs in one state that got there (or, if unfinished, were added) more than
   * `graceMs` ago. Returns the ids of the removed jobs.
   */
  async clean(graceMs: number, status: Exclude<JobStatus, 'active'> = 'completed'): Promise<string[]> {
    if (!Number.isFinite(graceMs) || graceMs < 0) throw new Error('graceMs must be zero or more')
    await this.ensureReady()
    const all = (command: 'LRANGE' | 'ZRANGE', group: string): Promise<string[]> =>
      this.redisClient.send(command, [this.getKey(group), '0', '-1'])
    const ids = status === 'waiting'
      ? (await Promise.all([all('ZRANGE', 'prioritized'), all('LRANGE', 'waiting')])).flat()
      : await all(status === 'delayed' ? 'ZRANGE' : 'LRANGE', status)

    const cutoff = Date.now() - graceMs
    const finished = status === 'completed' || status === 'failed'
    const removed: string[] = []
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = await Promise.all(ids.slice(i, i + 50).map(async (id) => {
        const [finishedOn, timestamp] = await this.redisClient.send('HMGET', [this.getJobKey(id), 'finishedOn', 'timestamp']) as Array<string | null>
        // An id without a job is a leftover; a finished job without a finish time was just retried
        const leftover = !finishedOn && !timestamp
        const since = Number(finished ? finishedOn : timestamp)
        const due = leftover || (since > 0 && since <= cutoff)
        return due && await this.removeJob(id, { unlessActive: true }) ? id : null
      }))
      removed.push(...chunk.filter(id => id !== null))
    }
    if (status === 'delayed' && removed.length > 0) await this.cronScheduler.reconcile()
    return removed
  }

  /**
   * Clear all job data from the queue using non-blocking SCAN + chunked UNLINK,
   * preserving operational metadata (`meta:paused`, `leader`, `coordinator`, `lock:*`).
   */
  async empty(): Promise<void> {
    await this.ensureReady()
    this.history.discard()
    await this.deleteKeysChunked(await this.findOwnKeys(OPERATIONAL_KEYS))
    this.events.emitQueueDrained(this.name)
    this.logger.info(`Queue ${this.name} emptied`)
  }

  /**
   * Permanently remove EVERY key belonging to this queue (including locks, pause state, and metadata).
   */
  async obliterate(options?: { force?: boolean }): Promise<void> {
    await this.ensureReady()
    if (!options?.force) {
      const activeCount = Number(await this.redisClient.send('LLEN', [this.getKey('active')])) || 0
      if (activeCount > 0) {
        throw new Error(`Cannot obliterate queue ${this.name} while ${activeCount} jobs are active (pass { force: true } to override)`)
      }
    }
    this.history.discard()
    await this.deleteKeysChunked(await this.findOwnKeys())
    await unregisterQueue(this.redisClient, this.prefix, this.name)
    this.registered = false
    this.events.emitQueueObliterated(this.name)
    this.logger.info(`Queue ${this.name} obliterated`)
  }

  /**
   * Find the keys this queue wrote. Queue names may contain colons, so the keys of a queue
   * called `mail:high` also start with those of `mail` and must be told apart.
   */
  private async findOwnKeys(except?: Set<string>): Promise<string[]> {
    const start = `${this.keyPrefix}:`
    const keys = await scanKeys(this.redisClient, `${escapeGlob(start)}*`)
    return keys.filter((key) => {
      const [group] = key.slice(start.length).split(':', 1)
      return QUEUE_KEYS.has(group) && !except?.has(group)
    })
  }

  private async deleteKeysChunked(keys: string[]): Promise<void> {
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
    const token = await this.lock.acquire(lockResource, {
      duration: job.leaseDuration,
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

  getCronScheduler(): CronScheduler {
    return this.cronScheduler
  }

  async scheduleCron(options: CronJobOptions<T>): Promise<string> {
    await this.ensureReady()
    this.register()
    return this.cronScheduler.schedule(options)
  }

  async unscheduleCron(jobId: string): Promise<boolean> {
    await this.ensureReady()
    return this.cronScheduler.unschedule(jobId)
  }

  getDeadLetterQueue(overrideOptions?: DeadLetterQueueOptions): DeadLetterQueue<T> {
    if (overrideOptions && (overrideOptions.queueSuffix || overrideOptions.removeFromOriginalQueue !== undefined || overrideOptions.ttlSeconds !== undefined || overrideOptions.maxSize !== undefined)) {
      return new DeadLetterQueue<T>(this, {
        ...this.defaultDeadLetterOptions,
        ...overrideOptions,
      })
    }
    if (!this.deadLetterQueue) {
      this.deadLetterQueue = new DeadLetterQueue<T>(this, this.defaultDeadLetterOptions)
    }
    return this.deadLetterQueue
  }

  getDefaultDeadLetterOptions(): DeadLetterQueueOptions | undefined {
    return this.defaultDeadLetterOptions
  }

  async moveJobToDeadLetter(job: Job<T>, reason: string, overrideOptions?: DeadLetterQueueOptions): Promise<boolean> {
    const dlq = this.getDeadLetterQueue(overrideOptions)
    await dlq.moveToDeadLetter(job, reason)
    return true
  }

  async moveToDeadLetter(jobId: string, reason: string, overrideOptions?: DeadLetterQueueOptions): Promise<boolean> {
    const job = await this.getJob(jobId)
    if (!job) {
      return false
    }
    return this.moveJobToDeadLetter(job, reason, overrideOptions)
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
   * Atomically remove multiple jobs from the queue in parallel chunks.
   */
  async bulkRemove(jobIds: string[]): Promise<number> {
    if (!jobIds.length) return 0
    await this.ensureReady()

    let removedCount = 0
    const chunkSize = 50
    for (let i = 0; i < jobIds.length; i += chunkSize) {
      const chunk = jobIds.slice(i, i + chunkSize)
      const results = await Promise.all(chunk.map(async (jobId) => {
        const exists = await this.redisClient.exists(this.getJobKey(jobId))
        if (!exists) return 0
        await this.removeJob(jobId)
        return 1
      }))
      for (const n of results) removedCount += n
    }

    this.logger.debug(`Bulk removed ${removedCount} jobs from queue ${this.name}`)
    return removedCount
  }

  /**
   * Atomically pause multiple jobs in parallel chunks (moves them from waiting/delayed into per-job paused list).
   */
  async bulkPause(jobIds: string[]): Promise<number> {
    if (!jobIds.length) return 0
    await this.ensureReady()

    let pausedCount = 0
    const chunkSize = 50
    for (let i = 0; i < jobIds.length; i += chunkSize) {
      const chunk = jobIds.slice(i, i + chunkSize)
      const results = await Promise.all(chunk.map(jobId =>
        scriptLoader.execCommand(
          this.redisClient,
          'bulkPauseJob',
          [
            this.getKey('waiting'),
            this.getKey('delayed'),
            this.getKey('paused'),
            this.getJobKey(jobId),
            this.getKey('prioritized'),
            this.getKey('delayed-priorities'),
          ],
          [jobId],
        ),
      ))
      for (const r of results) {
        if (Number(r) === 1) pausedCount += 1
      }
    }

    this.logger.debug(`Bulk paused ${pausedCount} jobs in queue ${this.name}`)
    return pausedCount
  }

  /**
   * Atomically resume multiple paused jobs in parallel chunks (restoring delayed score if still in the future).
   */
  async bulkResume(jobIds: string[]): Promise<number> {
    if (!jobIds.length) return 0
    await this.ensureReady()

    const now = Date.now().toString()
    let resumedCount = 0
    const chunkSize = 50
    for (let i = 0; i < jobIds.length; i += chunkSize) {
      const chunk = jobIds.slice(i, i + chunkSize)
      const results = await Promise.all(chunk.map(jobId =>
        scriptLoader.execCommand(
          this.redisClient,
          'bulkResumeJob',
          [
            this.getKey('paused'),
            this.getKey('waiting'),
            this.getKey('delayed'),
            this.getJobKey(jobId),
            this.getKey('prioritized'),
            this.getKey('delayed-priorities'),
          ],
          [jobId, now],
        ),
      ))
      for (const r of results) {
        if (Number(r) === 1) resumedCount += 1
      }
    }

    if (resumedCount > 0) {
      this.wakeWorker()
    }

    this.logger.debug(`Bulk resumed ${resumedCount} jobs in queue ${this.name}`)
    return resumedCount
  }

  /**
   * Add a job class to the queue (serializing plain payload data for safe Redis round-trips).
   * Enforces `uniqueId()` / `uniqueFor` via a TTL-backed lock released upon completion/failure
   * instead of permanently occupying `jobId` (preventing permanent ShouldBeUnique deadlocks).
   */
  async dispatchJob(job: JobContract, ...args: any[]): Promise<Job<any>> {
    await this.ensureReady()
    const uniqueId = job.uniqueId?.()
    const extra: Record<string, any> = {}
    let uniqueLockKey: string | undefined
    let uniqueLockToken: string | undefined

    if (uniqueId) {
      uniqueLockKey = `${this.keyPrefix}:unique:${uniqueId}`
      const jobId = generateId()
      uniqueLockToken = jobId
      const uniqueForSec = typeof (job as any).uniqueFor === 'number' && Number.isFinite((job as any).uniqueFor) && (job as any).uniqueFor > 0
        ? (job as any).uniqueFor
        : 3600
      const ttlMs = Math.max(1000, Math.floor(uniqueForSec * 1000))

      const acquired = await this.redisClient.send('SET', [
        uniqueLockKey,
        uniqueLockToken,
        'NX',
        'PX',
        ttlMs.toString(),
      ])

      if (acquired !== 'OK') {
        const existingId = await this.redisClient.get(uniqueLockKey)
        if (existingId) {
          const existing = await this.getJob(existingId)
          if (existing) {
            return existing
          }
          // Existing job hash was already deleted while lock lingered; return lightweight handle
          const stub = new Job<T>(this, existingId)
          stub.name = this.name
          return stub
        }
      }

      extra._uniqueKey = uniqueLockKey
      extra._uniqueToken = uniqueLockToken
    }

    const jobData = serializeJobContract(job, args, extra)
    const jobOptions: JobOptions = {
      delay: job.delay,
      attempts: job.tries,
      timeout: job.timeout,
      backoff: job.backoff,
      jobId: uniqueLockToken,
      removeOnComplete: false,
      removeOnFail: false,
    }

    this.logger.debug(`Adding job ${job.constructor.name} to queue ${this.name}`)
    try {
      return await this.add(jobData as T, jobOptions)
    }
    catch (err) {
      if (uniqueLockKey && uniqueLockToken) {
        await scriptLoader.execCommand(this.redisClient, 'lockRelease', [uniqueLockKey], [uniqueLockToken]).catch(() => {})
      }
      throw err
    }
  }

  processJobs(concurrency = 1): void {
    this.process(concurrency, async (job) => {
      const dataTimeout = (job.data && typeof job.data === 'object') ? (job.data as any).payload?.timeout ?? (job.data as any).job?.timeout : undefined
      // The worker already applies the job's own timeout
      return job.opts.timeout || !dataTimeout
        ? this.jobProcessor.process(job)
        : this.jobProcessor.processWithTimeout(job, dataTimeout)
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
      const uniqueId = job.uniqueId?.()
      const jobData = serializeJobContract(job, [], { batchId, batchIndex: index })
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
   * Retry a failed job in place (works for both standard jobs and job classes), optionally
   * replacing a job class's constructor arguments. Returns null, changing nothing, when the
   * job does not exist or is not failed.
   */
  async retryJob(jobId: string, newArgs?: any[]): Promise<Job<T> | null> {
    const job = await this.getJob(jobId)
    if (!job) {
      this.logger.warn(`Job ${jobId} not found for retry`)
      return null
    }

    const newData = newArgs && this.isJobClass(job.data)
      ? { ...(job.data as Record<string, any>), args: newArgs } as T
      : undefined
    if (!await job.retry(newData)) {
      this.logger.warn(`Job ${jobId} was not retried because it is not failed`)
      return null
    }
    return job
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

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}
