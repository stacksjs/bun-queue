import type { RedisClient } from 'bun'
import type { Database } from 'bun:sqlite'
import type { QueueManager } from '../queue-manager'
import type { JobOptions, QueueConfig, QueueDriverName } from '../types'
import type { FailedJob, FailedJobListOptions, FailedJobProvider, FailedJobRetention } from './failed-job-provider'
import { config as globalConfig } from '../config'
import { createLogger } from '../logger'
import { getQueueManager } from '../queue-manager'
import { toError, withoutSubmissionLimits } from '../utils'
import { DatabaseFailedJobProvider, RedisFailedJobProvider } from './failed-job-provider'

export interface FailedJobManagerOptions extends FailedJobRetention {
  /**
   * Start of the keys of the records. By default `failed_jobs`, followed by the prefix of the
   * queues if they have one of their own, so that applications sharing a server stay apart.
   */
  prefix?: string
  table?: string
  path?: string
  url?: string
  db?: Database
  client?: RedisClient
  queueConfig?: QueueConfig
  queueManager?: QueueManager
}

function defaultPrefix(queueConfig?: QueueConfig): string {
  const queuePrefix = queueConfig?.prefix ?? globalConfig.prefix ?? 'queue'
  return queuePrefix === 'queue' ? 'failed_jobs' : `failed_jobs:${queuePrefix}`
}

export class FailedJobManager {
  private readonly provider: FailedJobProvider
  private readonly queueManager?: QueueManager
  private readonly retention: FailedJobRetention
  private readonly logger = createLogger('failed')

  constructor(driver: QueueDriverName = 'redis', options: FailedJobManagerOptions = {}) {
    this.queueManager = options.queueManager
    this.retention = { maxAge: options.maxAge, maxCount: options.maxCount }
    for (const [name, limit] of Object.entries(this.retention)) {
      if (limit !== undefined && !(limit >= 0)) throw new Error(`${name} of failed jobs must not be negative`)
    }
    if (options.queueConfig?.logLevel) {
      this.logger.setLevel(options.queueConfig.logLevel)
    }
    switch (driver) {
      case 'redis':
      case 'dragonfly':
      case 'valkey':
      case 'memory': {
        const cfg: QueueConfig | RedisClient | undefined = options.client
          ?? (options.url ? { ...options.queueConfig, driver, [driver]: { url: options.url } } : options.queueConfig)
          ?? { driver }
        this.provider = new RedisFailedJobProvider(options.prefix || defaultPrefix(options.queueConfig), cfg)
        break
      }
      case 'database':
        this.provider = new DatabaseFailedJobProvider(options.table || 'failed_jobs', {
          path: options.path ?? options.queueConfig?.database?.path,
          db: options.db ?? options.queueConfig?.database?.db,
        })
        break
      default:
        throw new Error(`Unsupported failed job driver: ${String(driver)}`)
    }
  }

  close(): void {
    this.provider.close()
  }

  [Symbol.dispose](): void {
    this.close()
  }

  async log(
    connection: string,
    queue: string,
    payload: string,
    exception: Error,
    options?: JobOptions,
  ): Promise<string> {
    const id = await this.provider.log(connection, queue, payload, exception, options)
    if (this.retention.maxAge !== undefined || this.retention.maxCount !== undefined) {
      await this.provider.trim?.(this.retention).catch((err) => {
        this.logger.warn(`Could not remove old records of failed jobs: ${toError(err).message}`)
      })
    }
    return id
  }

  async all(options?: FailedJobListOptions): Promise<FailedJob[]> {
    return this.provider.all(options)
  }

  async find(id: string): Promise<FailedJob | null> {
    return this.provider.find(id)
  }

  /**
   * Atomically claim and re-enqueue a failed job (preserving saved `JobOptions` while stripping
   * stale `jobId`, `delay`, `dependsOn`, `repeat`, `deduplication`, and TTL). Restores the record if enqueue fails.
   */
  async retry(id: string, managerOverride?: QueueManager): Promise<boolean> {
    const claimed = typeof this.provider.claim === 'function'
    const failedJob = claimed
      ? await this.provider.claim!(id)
      : await this.find(id)
    if (!failedJob) {
      return false
    }

    try {
      const payload = JSON.parse(failedJob.payload)
      const manager = managerOverride || this.queueManager || getQueueManager()
      const targetConnection = failedJob.connection || manager.getDefaultConnection()
      const targetQueue = manager.connection(targetConnection).queue(failedJob.queue || 'default')

      let retryOpts: JobOptions | undefined
      if (failedJob.options) {
        const {
          jobId: _ignoredJobId,
          delay: _ignoredDelay,
          dependsOn: _ignoredDeps,
          repeat: _ignoredRepeat,
          ...cleanOpts
        } = withoutSubmissionLimits(failedJob.options)
        retryOpts = cleanOpts
      }

      this.logger.info(`Retrying failed job ${id} on ${targetConnection}:${failedJob.queue}`)
      await targetQueue.add(payload, retryOpts)
      if (!claimed) {
        await this.provider.forget(id)
      }
      return true
    }
    catch (error) {
      if (claimed && typeof this.provider.restore === 'function') {
        await this.provider.restore(failedJob).catch(() => {})
      }
      this.logger.error(`Failed to retry job ${id}: ${toError(error).message}`)
      return false
    }
  }

  async retryAll(managerOverride?: QueueManager): Promise<{ retried: number, failed: number }> {
    const failedJobs = await this.all()
    let retried = 0
    let failed = 0

    for (const job of failedJobs) {
      const success = await this.retry(job.id, managerOverride)
      if (success) retried += 1
      else failed += 1
    }

    return { retried, failed }
  }

  async forget(id: string): Promise<boolean> {
    return this.provider.forget(id)
  }

  async flush(hours?: number): Promise<void> {
    return this.provider.flush(hours)
  }

  async prune(hours: number): Promise<number> {
    return this.provider.prune(hours)
  }

  async count(): Promise<number> {
    return this.provider.count()
  }

  async getFailedJobsByQueue(queue: string): Promise<FailedJob[]> {
    const allJobs = await this.all()
    return allJobs.filter(job => job.queue === queue)
  }

  async getFailedJobsByConnection(connection: string): Promise<FailedJob[]> {
    const allJobs = await this.all()
    return allJobs.filter(job => job.connection === connection)
  }
}
