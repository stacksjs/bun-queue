import type { RedisClient } from 'bun'
import type { Database } from 'bun:sqlite'
import type { QueueConfig, QueueDriverName } from '../types'
import type { FailedJob, FailedJobProvider } from './failed-job-provider'
import { createLogger } from '../logger'
import { getQueueManager } from '../queue-manager'
import { toError } from '../utils'
import { DatabaseFailedJobProvider, RedisFailedJobProvider } from './failed-job-provider'

export interface FailedJobManagerOptions {
  prefix?: string
  table?: string
  path?: string
  db?: Database
  client?: RedisClient
  queueConfig?: QueueConfig
}

export class FailedJobManager {
  private readonly provider: FailedJobProvider
  private readonly logger = createLogger('failed')

  constructor(driver: QueueDriverName = 'redis', options: FailedJobManagerOptions = {}) {
    switch (driver) {
      case 'redis':
      case 'dragonfly':
      case 'valkey':
      case 'memory': {
        const cfg: QueueConfig | RedisClient | undefined = options.client
          ?? options.queueConfig
          ?? { driver }
        this.provider = new RedisFailedJobProvider(options.prefix || 'failed_jobs', cfg)
        break
      }
      case 'database':
        this.provider = new DatabaseFailedJobProvider(options.table || 'failed_jobs', {
          path: options.path,
          db: options.db,
        })
        break
      default:
        throw new Error(`Unsupported failed job driver: ${String(driver)}`)
    }
  }

  async log(connection: string, queue: string, payload: string, exception: Error): Promise<string> {
    return this.provider.log(connection, queue, payload, exception)
  }

  async all(): Promise<FailedJob[]> {
    return this.provider.all()
  }

  async find(id: string): Promise<FailedJob | null> {
    return this.provider.find(id)
  }

  /**
   * Re-enqueue a failed job onto its original connection/queue BEFORE removing
   * its failed-job record (prevents silent data loss on enqueue failure).
   */
  async retry(id: string): Promise<boolean> {
    const failedJob = await this.find(id)
    if (!failedJob) {
      return false
    }

    try {
      const payload = JSON.parse(failedJob.payload)
      const manager = getQueueManager()
      const targetConnection = failedJob.connection || manager.getDefaultConnection()
      const targetQueue = manager.connection(targetConnection).queue(failedJob.queue || 'default')

      this.logger.info(`Retrying failed job ${id} on ${targetConnection}:${failedJob.queue}`)
      await targetQueue.add(payload)
      await this.provider.forget(id)
      return true
    }
    catch (error) {
      this.logger.error(`Failed to retry job ${id}: ${toError(error).message}`)
      return false
    }
  }

  async retryAll(): Promise<{ retried: number, failed: number }> {
    const failedJobs = await this.all()
    let retried = 0
    let failed = 0

    for (const job of failedJobs) {
      const success = await this.retry(job.id)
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
