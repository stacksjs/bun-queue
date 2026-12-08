import type { Queue } from './queue'
import { createLogger } from './logger'
import { toError } from './utils'

export interface CleanupOptions {
  /**
   * Maximum number of evictable completed jobs to retain (default: 1000)
   */
  maxCompletedJobs?: number

  /**
   * Maximum number of evictable failed jobs to retain (default: 1000)
   */
  maxFailedJobs?: number

  /**
   * Maximum lifetime of completed jobs in milliseconds (default: 7 days)
   */
  completedJobLifetime?: number

  /**
   * Maximum lifetime of failed jobs in milliseconds (default: 30 days)
   */
  failedJobLifetime?: number

  /**
   * Cleanup interval in milliseconds (default: 1 hour)
   */
  cleanupInterval?: number
}

export class CleanupService {
  private readonly queue: Queue
  private readonly logger = createLogger('cleanup')
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private inFlight: Promise<void> | null = null
  private readonly options: Required<CleanupOptions>

  constructor(queue: Queue, options: CleanupOptions = {}) {
    this.queue = queue
    if ('getLogLevel' in queue && typeof queue.getLogLevel === 'function') {
      this.logger.setLevel(queue.getLogLevel())
    }
    this.options = {
      maxCompletedJobs: Math.max(0, options.maxCompletedJobs ?? 1000),
      maxFailedJobs: Math.max(0, options.maxFailedJobs ?? 1000),
      completedJobLifetime: Math.max(0, options.completedJobLifetime ?? 7 * 24 * 60 * 60 * 1000),
      failedJobLifetime: Math.max(0, options.failedJobLifetime ?? 30 * 24 * 60 * 60 * 1000),
      cleanupInterval: Math.max(100, options.cleanupInterval ?? 60 * 60 * 1000),
    }

    this.logger.debug(`Cleanup service created for queue ${queue.name}`)
  }

  start(): void {
    if (this.running) return
    this.running = true

    this.logger.info(`Starting cleanup service for queue ${this.queue.name}`)

    this.timer = setInterval(() => {
      if (!this.running || this.inFlight) return
      const run = this.cleanup().finally(() => {
        if (this.inFlight === run) {
          this.inFlight = null
        }
      })
      this.inFlight = run
    }, this.options.cleanupInterval)

    if (typeof this.timer.unref === 'function') {
      this.timer.unref()
    }
  }

  async stop(): Promise<void> {
    if (!this.running && !this.inFlight) return
    this.running = false

    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }

    if (this.inFlight) {
      await this.inFlight.catch(() => {})
    }

    this.logger.info(`Stopped cleanup service for queue ${this.queue.name}`)
  }

  /**
   * Run cleanup of completed and failed jobs.
   */
  async cleanup(): Promise<void> {
    if (!this.queue.isLeader()) {
      return
    }

    try {
      this.logger.debug(`Running cleanup for queue ${this.queue.name}`)
      await this.cleanupByStatus('completed', this.options.maxCompletedJobs, this.options.completedJobLifetime)
      await this.cleanupByStatus('failed', this.options.maxFailedJobs, this.options.failedJobLifetime)
    }
    catch (error) {
      this.logger.error(`Error during cleanup for queue ${this.queue.name}: ${toError(error).message}`)
    }
  }

  private async cleanupByStatus(
    status: 'completed' | 'failed',
    maxRetained: number,
    maxLifetimeMs: number,
  ): Promise<void> {
    const jobs = await this.queue.getJobs(status)
    if (jobs.length === 0) return

    const now = Date.now()
    const evictable = jobs.filter(job => !job.opts.keepJobs)
    if (evictable.length === 0) return

    const idsToRemove = new Set<string>()

    // 1. Remove jobs older than maxLifetimeMs (falling back to timestamp if finishedOn missing)
    for (const job of evictable) {
      const refTime = job.finishedOn ?? job.timestamp
      if (refTime && now - refTime > maxLifetimeMs) {
        idsToRemove.add(job.id)
      }
    }

    // 2. Keep at most maxRetained evictable jobs (oldest evicted first)
    const remainingEvictable = evictable.filter(job => !idsToRemove.has(job.id))
    if (remainingEvictable.length > maxRetained) {
      const excessCount = remainingEvictable.length - maxRetained
      remainingEvictable.sort((a, b) => (a.finishedOn ?? a.timestamp) - (b.finishedOn ?? b.timestamp))
      for (let i = 0; i < excessCount; i++) {
        idsToRemove.add(remainingEvictable[i].id)
      }
    }

    if (idsToRemove.size === 0) return

    this.logger.info(`Removing ${idsToRemove.size} ${status} jobs from queue ${this.queue.name}`)
    for (const jobId of idsToRemove) {
      if (!this.running && this.timer !== null) break
      await this.queue.removeJob(jobId)
    }
  }
}
