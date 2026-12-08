import type { Queue } from './queue'
import { createLogger } from './logger'
import { toError } from './utils'

export interface CleanupOptions {
  /** Whether automatic cleanup is enabled (default: true) */
  enabled?: boolean
  /** Maximum number of evictable completed jobs to retain (default: 1000) */
  maxCompletedJobs?: number
  /** Alias for maxCompletedJobs */
  maxCompleted?: number
  /** Maximum number of evictable failed jobs to retain (default: 1000) */
  maxFailedJobs?: number
  /** Alias for maxFailedJobs */
  maxFailed?: number
  /** Maximum lifetime of completed jobs in milliseconds (default: 7 days) */
  completedJobLifetime?: number
  /** Maximum lifetime of failed jobs in milliseconds (default: 30 days) */
  failedJobLifetime?: number
  /** Shared max age alias in milliseconds */
  maxAge?: number
  /** Cleanup interval in milliseconds (default: 1 hour) */
  cleanupInterval?: number
  /** Alias for cleanupInterval */
  interval?: number
  /** Keep all jobs by default */
  keepJobs?: boolean
}

interface ResolvedCleanupOptions {
  maxCompletedJobs: number
  maxFailedJobs: number
  completedJobLifetime: number
  failedJobLifetime: number
  cleanupInterval: number
  keepJobs: boolean
}

export class CleanupService {
  private readonly queue: Queue
  private readonly logger = createLogger('cleanup')
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private stopped = false
  private inFlight: Promise<void> | null = null
  private readonly options: ResolvedCleanupOptions

  constructor(queue: Queue, options: CleanupOptions = {}) {
    this.queue = queue
    if ('getLogLevel' in queue && typeof queue.getLogLevel === 'function') {
      this.logger.setLevel(queue.getLogLevel())
    }
    this.options = {
      maxCompletedJobs: Math.max(0, options.maxCompletedJobs ?? options.maxCompleted ?? 1000),
      maxFailedJobs: Math.max(0, options.maxFailedJobs ?? options.maxFailed ?? 1000),
      completedJobLifetime: Math.max(0, options.completedJobLifetime ?? options.maxAge ?? 7 * 24 * 60 * 60 * 1000),
      failedJobLifetime: Math.max(0, options.failedJobLifetime ?? options.maxAge ?? 30 * 24 * 60 * 60 * 1000),
      cleanupInterval: Math.max(100, options.cleanupInterval ?? options.interval ?? 60 * 60 * 1000),
      keepJobs: Boolean(options.keepJobs),
    }

    this.logger.debug(`Cleanup service created for queue ${queue.name}`)
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.stopped = false

    this.logger.info(`Starting cleanup service for queue ${this.queue.name}`)

    this.timer = setInterval(() => {
      if (!this.running || this.inFlight) return
      const run = this.cleanup(true).finally(() => {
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
    this.stopped = true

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
   * Run cleanup of completed and failed jobs in paginated windows to avoid OOM.
   */
  async cleanup(fromTimer = false): Promise<void> {
    if (this.options.keepJobs || !this.queue.isLeader()) {
      return
    }

    try {
      this.logger.debug(`Running cleanup for queue ${this.queue.name}`)
      await this.cleanupByStatus('completed', this.options.maxCompletedJobs, this.options.completedJobLifetime, fromTimer)
      if (fromTimer && this.stopped) return
      await this.cleanupByStatus('failed', this.options.maxFailedJobs, this.options.failedJobLifetime, fromTimer)
    }
    catch (error) {
      this.logger.error(`Error during cleanup for queue ${this.queue.name}: ${toError(error).message}`)
    }
  }

  private async cleanupByStatus(
    status: 'completed' | 'failed',
    maxRetained: number,
    maxLifetimeMs: number,
    fromTimer: boolean,
  ): Promise<void> {
    const listKey = this.queue.getKey(status)
    const total = Number(await this.queue.redisClient.send('LLEN', [listKey])) || 0
    if (total === 0) return

    const now = Date.now()
    const pageSize = 200
    const evictableMeta: Array<{ id: string, refTime: number }> = []
    const idsToRemove = new Set<string>()

    // Scan list in bounded windows instead of hydrating every job hash into memory simultaneously
    for (let offset = 0; offset < total; offset += pageSize) {
      if (fromTimer && this.stopped) return
      const jobs = await this.queue.getJobs(status, offset, offset + pageSize - 1)
      if (jobs.length === 0) break

      for (const job of jobs) {
        if (job.opts.keepJobs) continue
        const refTime = job.finishedOn ?? job.timestamp
        if (refTime && now - refTime > maxLifetimeMs) {
          idsToRemove.add(job.id)
        }
        else {
          evictableMeta.push({ id: job.id, refTime })
        }
      }
    }

    // Keep at most maxRetained evictable jobs (oldest evicted first)
    if (evictableMeta.length > maxRetained) {
      const excessCount = evictableMeta.length - maxRetained
      evictableMeta.sort((a, b) => a.refTime - b.refTime)
      for (let i = 0; i < excessCount; i++) {
        idsToRemove.add(evictableMeta[i].id)
      }
    }

    if (idsToRemove.size === 0) return

    this.logger.info(`Removing ${idsToRemove.size} ${status} jobs from queue ${this.queue.name}`)
    const toDelete = Array.from(idsToRemove)
    const chunkSize = 50
    for (let i = 0; i < toDelete.length; i += chunkSize) {
      if (fromTimer && this.stopped) break
      const chunk = toDelete.slice(i, i + chunkSize)
      await Promise.all(chunk.map(jobId => this.queue.removeJob(jobId)))
    }
  }
}
