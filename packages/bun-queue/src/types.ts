import type { RedisClient } from 'bun'
import type { MemoryStore } from './drivers/memory-client'
import type { Job } from './job'
import type { Queue } from './queue'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent'
export type LogFormat = 'text' | 'json'

export interface LogEntry {
  timestamp: string
  level: Exclude<LogLevel, 'silent'>
  scope: string
  message: string
  context?: Record<string, unknown>
  args?: any[]
}

export type LogSink = (entry: LogEntry) => void

/**
 * A job in the same queue by its id, or a job in another queue. A queue given by name has the
 * same prefix unless `prefix` says otherwise.
 */
export type JobDependency = string | { id: string, queue: Queue<any> | string, prefix?: string }

export type QueueOverflowPolicy = 'reject' | 'dropOldest'

export interface TraceContext {
  traceparent?: string
  tracestate?: string
}

export interface JobDeduplicationOptions {
  /** Deduplication key identifier (scoped per queue). */
  id: string
  /** Optional TTL in milliseconds for the dedup window (omit for job-lifetime dedup). */
  ttl?: number
  /** Extend the dedup TTL whenever a duplicate enqueue arrives (debounce mode). */
  extend?: boolean
  /** Replace the existing job's payload (and delay if delayed) on duplicate enqueue. */
  replace?: boolean
}

export interface QueueHooks<T = unknown, R = unknown> {
  onBeforeAdd?: (ctx: { queue: string, data: T, options: JobOptions, trace?: TraceContext }) => void | Promise<void>
  onBeforeProcess?: (ctx: { job: Job<T>, queue: string, trace?: TraceContext }) => void | Promise<void>
  onAfterProcess?: (ctx: { job: Job<T>, queue: string, result: R, durationMs: number, trace?: TraceContext }) => void | Promise<void>
  onError?: (ctx: { job: Job<T>, queue: string, error: Error, durationMs: number, trace?: TraceContext }) => void | Promise<void>
}

export interface QueueConfig {
  driver?: QueueDriverName
  verbose?: boolean
  logLevel?: LogLevel
  logFormat?: LogFormat
  logSink?: LogSink
  redis?: {
    url?: string
    client?: RedisClient
  }
  dragonfly?: {
    url?: string
    client?: RedisClient
  }
  valkey?: {
    url?: string
    client?: RedisClient
  }
  memory?: {
    store?: MemoryStore
  }
  database?: {
    path?: string
    table?: string
    db?: any
  }
  table?: string
  prefix?: string
  /**
   * Format Redis keys with hash tags (`${prefix}:{${name}}`) so all keys for a
   * queue hash to the same slot in Redis Cluster (prevents CROSSSLOT errors).
   */
  clusterHashTags?: boolean
  /**
   * Publish the events of this queue to other processes, which receive them through
   * `RemoteQueueEvents`. Default true; only Redis-compatible drivers can do this.
   */
  publishEvents?: boolean
  defaultJobOptions?: JobOptions
  limiter?: RateLimiter
  metrics?: {
    /** Sample counts and latencies of this process, see `getMetrics()`. Default false. */
    enabled?: boolean
    collectInterval?: number
    /**
     * Record how many jobs finish, for `getMetricsHistory()` and the charts of the dashboard.
     * Kept per minute for a day and per hour for a month. Default true.
     */
    persistToRedis?: boolean
  }
  cleanup?: {
    enabled?: boolean
    interval?: number
    maxAge?: number
    maxCompleted?: number
    maxFailed?: number
    keepJobs?: boolean
  }
  stalledJobCheckInterval?: number
  maxStalledJobRetries?: number
  /**
   * How long an active job may go without a heartbeat before the stalled-job
   * checker returns it to the queue, in milliseconds. Default 30000.
   *
   * A worker heartbeats every job it runs at a third of this (or of the job's
   * own `lease`) for as long as the handler is alive, so a long job on a live
   * worker is never taken back; a job whose worker died is recovered within
   * one threshold of its last heartbeat.
   */
  stalledThreshold?: number
  /**
   * Provide a lock through `getLock()` and use it in `processJobWithLock()`. Default true. Workers
   * don't need it: a job is only ever handed to one of them at a time.
   */
  distributedLock?: boolean
  defaultDeadLetterOptions?: DeadLetterQueueOptions
  /** Maximum number of pending jobs (waiting + prioritized + delayed) before applying `overflowPolicy`. */
  maxQueueSize?: number
  /** Backpressure strategy when `maxQueueSize` is reached: `'reject'` (default) or `'dropOldest'`. */
  overflowPolicy?: QueueOverflowPolicy
  /** OpenTelemetry-friendly lifecycle hooks for tracing, metrics, and auditing. */
  hooks?: QueueHooks<any, unknown>
  horizontalScaling?: {
    enabled?: boolean
    instanceId?: string
    maxWorkersPerInstance?: number
    jobsPerWorker?: number
    leaderElection?: {
      heartbeatInterval?: number
      leaderTimeout?: number
    }
    workCoordination?: {
      pollInterval?: number
      keyPrefix?: string
    }
  }
}

export type QueueDriverName = 'redis' | 'dragonfly' | 'valkey' | 'memory' | 'database'
export type RedisCompatibleDriverName = 'redis' | 'dragonfly' | 'valkey'

export interface QueueManagerConfig {
  default?: string
  connections?: Record<string, QueueConnectionConfig>
  /** Where a `QueueWorker` records jobs that failed for good, see `FailedJobManager`. */
  failed?: {
    /** Default: the driver of the worker's connection. */
    driver?: QueueDriverName
    table?: string
    prefix?: string
    path?: string
    url?: string
    /** Drop records older than this (ms). By default, they are kept until you remove them. */
    maxAge?: number
    /** Keep only this many records, the newest ones. */
    maxCount?: number
  }
  batching?: {
    driver: QueueDriverName
    table?: string
    prefix?: string
  }
}

export interface QueueConnectionConfig extends QueueConfig {
  driver: QueueDriverName
  table?: string
}

export type { RedisClient }

/** `blocked` jobs wait for the jobs in their `dependsOn`. */
export type JobStatus = 'waiting' | 'active' | 'completed' | 'failed' | 'delayed' | 'paused' | 'blocked'
export type JobState = JobStatus | 'unknown'

/**
 * Retry backoff, in milliseconds.
 *
 * The object form describes a strategy: `fixed` waits `delay` before every
 * retry, `exponential` doubles it each attempt (`delay * 2 ** (n - 1)`).
 * Set `jitter: true` for full jitter `[0, delay]` or a fraction in `(0, 1]`
 * for symmetric jitter around `delay`.
 *
 * The array form gives an explicit per-attempt schedule — `[1000, 5000, 30000]`
 * waits 1s after the first failure, 5s after the second, and 30s after the
 * third and every one after it. This is what job classes express through
 * `withBackoff()`, and it is accepted here so the same schedule survives a
 * plain `queue.add()`.
 */
export type BackoffOptions =
  | {
    type: 'fixed' | 'exponential'
    delay: number
    jitter?: boolean | number
  }
  | number[]

export interface JobOptions {
  delay?: number
  attempts?: number
  backoff?: BackoffOptions
  removeOnComplete?: boolean | number
  removeOnFail?: boolean | number
  priority?: number
  lifo?: boolean
  timeout?: number
  jobId?: string
  repeat?: {
    every?: number
    limit?: number
    count?: number
    cron?: string
    tz?: string
    startDate?: Date | number
    endDate?: Date | number
    /** Internal schedule registry key linking repeatable runs to a registered CronScheduler schedule. */
    key?: string
  }
  /**
   * Jobs that have to complete before this one runs. A job in another queue is given with its
   * queue, which must be on the same server.
   */
  dependsOn?: JobDependency | JobDependency[]
  /**
   * Behavior when a prerequisite in `dependsOn` permanently fails:
   * - `'wait'` (default): keep waiting, in case the prerequisite is retried
   * - `'fail'`: fail this job too, once a worker gets to it
   * - `'ignore'`: go on as if the prerequisite had completed
   */
  onDependencyFail?: 'wait' | 'fail' | 'ignore'
  keepJobs?: boolean
  deadLetter?: boolean | DeadLetterQueueOptions // Whether to use dead letter queue for this job
  /**
   * This job's own stall threshold in milliseconds, overriding the queue's
   * `stalledThreshold`: how long it may go without a heartbeat before it is
   * returned to the queue. The worker heartbeats it at a third of this.
   */
  lease?: number
  /** Relative expiration TTL in milliseconds from enqueue time; expired jobs are not executed. */
  ttl?: number
  /** Absolute expiration deadline (epoch ms); jobs claimed after this timestamp fail as expired. */
  expiresAt?: number
  /** TTL-based job deduplication / throttling / debouncing configuration. */
  deduplication?: JobDeduplicationOptions
  /** W3C Trace Context `traceparent` header propagated from producer to worker & child jobs. */
  traceparent?: string
  /** Optional W3C Trace Context `tracestate` header. */
  tracestate?: string
}

export interface RateLimiter {
  max: number
  duration: number
  keyPrefix?: string | ((_data: any) => string)
}

/** The plain data of a job. */
export interface JobRecord<T = any> {
  id: string
  name: string
  data: T
  opts: JobOptions
  progress: number
  delay: number
  timestamp: number
  attemptsMade: number
  stacktrace: string[]
  returnvalue: any
  finishedOn?: number
  processedOn?: number
  /** When the worker running the job last proved it alive (ms since epoch). */
  heartbeatAt?: number
  failedReason?: string
  dependencies?: string[]
  stalledCount?: number
  expiresAt?: number
  traceparent?: string
  tracestate?: string
}

export interface QueueEvents {
  jobAdded: (jobId: string, name: string) => void
  jobRemoved: (jobId: string) => void
  jobCompleted: (jobId: string, result: any) => void
  jobFailed: (jobId: string, error: Error) => void
  jobProgress: (jobId: string, progress: number) => void
  jobActive: (jobId: string) => void
  jobStalled: (jobId: string) => void
  jobDelayed: (jobId: string, delay: number) => void
  jobRetried: (jobId: string, attemptsMade: number) => void
  queuePaused: (queueName: string) => void
  queueResumed: (queueName: string) => void
  queueDrained: (queueName: string) => void
  queueObliterated: (queueName: string) => void
  queueClosed: (queueName: string) => void
  cronScheduled: (jobId: string, nextRunAt: number) => void
  leaderElected: (instanceId: string, term: number) => void
  leadershipLost: (instanceId: string) => void
  ready: () => void
  error: (error: Error) => void
  batchAdded: (batchId: string, jobIds: string[]) => void
  batchCompleted: (batchId: string, results: any[]) => void
  batchFailed: (batchId: string, errors: Error[]) => void
  batchProgress: (batchId: string, progress: number) => void
  groupCreated: (groupName: string) => void
  groupRemoved: (groupName: string) => void
  observableStarted: (observableId: string) => void
  observableStopped: (observableId: string) => void
  jobMovedToDeadLetter: (jobId: string, deadLetterQueueName: string, reason: string) => void
  jobRepublishedFromDeadLetter: (jobId: string, originalQueueName: string) => void
}

// Batch processing types
export interface BatchOptions extends JobOptions {
  batchSize?: number
  processTimeout?: number
}

export interface Batch<T = any> {
  id: string
  jobs: Job<T>[]
  opts: BatchOptions
  timestamp: number
  status: JobStatus | 'cancelled'
  processingAt?: number
  finishedAt?: number
  progress?: number
  error?: string
}

// Group types
export interface GroupOptions {
  name: string
  limit?: number
  maxConcurrency?: number
}

export interface Group {
  name: string
  limit: number
  maxConcurrency: number
  queues: string[]
}

// Observable types
export interface ObservableOptions {
  interval?: number
  autoStart?: boolean
}

export interface Observable {
  id: string
  queues: string[]
  interval: number
  running: boolean
}

// Priority Queue types
export type PriorityLevel = number
export const DEFAULT_PRIORITY_LEVEL = 0
export const MAX_PRIORITY_LEVELS = 10 // Support 0-9 priority levels by default

export interface PriorityQueueOptions {
  levels?: number // Number of priority levels to support
  defaultLevel?: number // Default priority level
}

// Dead Letter Queue options
export interface DeadLetterQueueOptions {
  queueSuffix?: string // Suffix to append to the queue name for the dead letter queue, defaults to '-dead-letter'
  maxRetries?: number // Maximum number of retries before moving to dead letter queue, defaults to 3
  processFailed?: boolean // Whether to automatically process failed jobs, defaults to false
  removeFromOriginalQueue?: boolean // Whether to remove the job from the original queue's failed list, defaults to true
  enabled?: boolean // Whether the dead letter queue is enabled by default, defaults to false
  ttlSeconds?: number // Optional TTL in seconds for dead-lettered job hashes
  maxSize?: number // Optional maximum number of jobs retained in the dead letter queue
}
