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

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop()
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
    const rawIds = await this.queue.redisClient.send('LRANGE', [listKey, '0', '-1']) as string[]
    if (!rawIds || rawIds.length === 0) return

    // Deduplicate snapshot IDs so concurrent list mutations never cause pagination drift or duplicate work
    const uniqueIds = Array.from(new Set(rawIds))
    const now = Date.now()
    const chunkSize = 50
    const evictableMeta: Array<{ id: string, refTime: number }> = []
    const idsToRemove = new Set<string>()

    // Fetch only metadata fields via HMGET (avoiding hydrating full job payloads/data)
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      if (fromTimer && this.stopped) return
      const slice = uniqueIds.slice(i, i + chunkSize)
      const metaRows = await Promise.all(
        slice.map(id =>
          this.queue.redisClient.send('HMGET', [
            this.queue.getJobKey(id),
            'opts',
            'finishedOn',
            'timestamp',
          ]) as Promise<Array<string | null>>,
        ),
      )

      for (let j = 0; j < slice.length; j++) {
        const jobId = slice[j]
        const row = metaRows[j]
        const optsRaw = Array.isArray(row) ? row[0] : null
        const finishedOnRaw = Array.isArray(row) ? row[1] : null
        const timestampRaw = Array.isArray(row) ? row[2] : null

        // Missing hash -> orphan ID in list; remove it
        if (optsRaw === null && finishedOnRaw === null && timestampRaw === null) {
          idsToRemove.add(jobId)
          continue
        }

        let keepJobs = false
        if (optsRaw) {
          try {
            const parsedOpts = JSON.parse(optsRaw)
            keepJobs = Boolean(parsedOpts?.keepJobs)
          }
          catch {
            keepJobs = false
          }
        }
        if (keepJobs) continue

        const finishedOn = finishedOnRaw ? Number.parseInt(finishedOnRaw, 10) : 0
        const timestamp = timestampRaw ? Number.parseInt(timestampRaw, 10) : 0
        const refTime = finishedOn || timestamp

        if (refTime && now - refTime > maxLifetimeMs) {
          idsToRemove.add(jobId)
        }
        else {
          evictableMeta.push({ id: jobId, refTime })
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
    for (let i = 0; i < toDelete.length; i += chunkSize) {
      if (fromTimer && this.stopped) break
      const chunk = toDelete.slice(i, i + chunkSize)
      await this.queue.bulkRemove(chunk)
    }
  }
}
