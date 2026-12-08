import type { RedisClient } from 'bun'
import type { MemoryStore } from './drivers/memory-client'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent'

export interface QueueConfig {
  driver?: QueueDriverName
  verbose?: boolean
  logLevel?: LogLevel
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
  }
  table?: string
  prefix?: string
  defaultJobOptions?: JobOptions
  limiter?: RateLimiter
  metrics?: {
    enabled: boolean
    collectInterval?: number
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
  distributedLock?: boolean
  defaultDeadLetterOptions?: DeadLetterQueueOptions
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
  failed?: {
    driver: RedisCompatibleDriverName | 'database'
    table?: string
    prefix?: string
  }
  batching?: {
    driver: RedisCompatibleDriverName | 'database'
    table?: string
    prefix?: string
  }
}

export interface QueueConnectionConfig extends QueueConfig {
  driver: QueueDriverName
  table?: string
}

export type { RedisClient }

export type JobStatus = 'waiting' | 'active' | 'completed' | 'failed' | 'delayed' | 'paused'

/**
 * Retry backoff, in milliseconds.
 *
 * The object form describes a strategy: `fixed` waits `delay` before every
 * retry, `exponential` doubles it each attempt (`delay * 2 ** (n - 1)`).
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
  }
  dependsOn?: string | string[]
  keepJobs?: boolean
  deadLetter?: boolean | DeadLetterQueueOptions // Whether to use dead letter queue for this job
  /**
   * This job's own stall threshold in milliseconds, overriding the queue's
   * `stalledThreshold`: how long it may go without a heartbeat before it is
   * returned to the queue. The worker heartbeats it at a third of this.
   */
  lease?: number
}

export interface RateLimiter {
  max: number
  duration: number
  keyPrefix?: string | ((_data: any) => string)
}

export interface Job<T = any> {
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
  status: JobStatus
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
  dynamicReordering?: boolean // Whether to allow dynamic reordering of jobs
  reorderInterval?: number // Interval in ms to check for reordering
}

// Dead Letter Queue options
export interface DeadLetterQueueOptions {
  queueSuffix?: string // Suffix to append to the queue name for the dead letter queue, defaults to '-dead-letter'
  maxRetries?: number // Maximum number of retries before moving to dead letter queue, defaults to 3
  processFailed?: boolean // Whether to automatically process failed jobs, defaults to false
  removeFromOriginalQueue?: boolean // Whether to remove the job from the original queue's failed list, defaults to true
  enabled?: boolean // Whether the dead letter queue is enabled by default, defaults to false
}
