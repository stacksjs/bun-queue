import type { Queue } from './queue'
import type { LogLevel } from './types'
import { scriptLoader } from './commands'
import { reconcileDependencies, releaseDependents } from './dependencies'
import { encodeRemoveMode } from './job'
import { afterFailure } from './job-execution'
import { addDueBatchJobs, recordBatchOutcome } from './jobs/batch-store'
import { createLogger } from './logger'
import { priorityArg } from './priority'
import { normalizeHash, toError } from './utils'

class StalledJobChecker {
  private readonly queue: Queue
  private readonly logger = createLogger('stalled')
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private stopped = false
  private inFlight: Promise<void> | null = null
  private readonly interval: number
  private readonly maxRetries: number

  constructor(queue: Queue, interval?: number, maxRetries?: number, logLevel?: LogLevel) {
    this.queue = queue
    this.interval = interval ?? 30000
    this.maxRetries = maxRetries ?? 3
    if (logLevel) {
      this.logger.setLevel(logLevel)
    }
    this.logger.debug(`Stalled job checker created for queue ${queue.name}`)
  }

  /**
   * Start the stalled job checker.
   */
  start(): void {
    if (this.running || this.interval <= 0)
      return
    this.running = true
    this.stopped = false

    this.logger.info(`Starting stalled job checker for queue ${this.queue.name}`)

    this.timer = setInterval(() => {
      if (!this.running || this.inFlight) return
      const run = Promise.all([this.checkStalledJobs(true), this.restoreSchedules(), this.releaseReadyJobs()]).then(() => {
        if (this.inFlight === run) {
          this.inFlight = null
        }
      })
      this.inFlight = run
    }, this.interval)

    if (typeof this.timer.unref === 'function') {
      this.timer.unref()
    }
  }

  /**
   * Stop the stalled job checker and wait for any in-flight pass to complete.
   */
  async stop(): Promise<void> {
    if (!this.running && !this.inFlight)
      return
    this.running = false
    this.stopped = true

    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }

    if (this.inFlight) {
      await this.inFlight.catch(() => {})
    }

    this.logger.info(`Stopped stalled job checker for queue ${this.queue.name}`)
  }

  /**
   * Bring back recurring schedules whose next run was lost, such as when a process died
   * between two runs.
   */
  private async restoreSchedules(): Promise<void> {
    if (!this.queue.isLeader()) return
    await this.queue.getCronScheduler().reconcile().catch((err) => {
      this.logger.error(`Error restoring schedules: ${toError(err).message}`)
    })
  }

  /** Add jobs to the queue that should be there but missed what they waited for. */
  private async releaseReadyJobs(): Promise<void> {
    if (!this.queue.isLeader()) return
    await reconcileDependencies(this.queue).catch((err) => {
      this.logger.error(`Error checking dependencies: ${toError(err).message}`)
    })
    await addDueBatchJobs(this.queue).catch((err) => {
      this.logger.warn(`Error adding jobs of batches: ${toError(err).message}`)
    })
  }

  /**
   * Check for stalled jobs using a fast active-leases scan before hydrating only
   * candidate overdue jobs, then recover or fail them atomically.
   */
  async checkStalledJobs(fromTimer = false): Promise<void> {
    try {
      // Only run on the elected leader when horizontal scaling is enabled
      if (fromTimer && !this.queue.isLeader()) {
        return
      }

      this.logger.debug(`Checking for stalled jobs in queue ${this.queue.name}`)

      const [activeIdsRaw, leasesRaw] = await Promise.all([
        this.queue.redisClient.send('LRANGE', [this.queue.getKey('active'), '0', '-1']),
        this.queue.redisClient.send('HGETALL', [this.queue.getKey('active-leases')]),
      ])

      const activeIds = Array.isArray(activeIdsRaw) ? activeIdsRaw.map(String) : []
      if (activeIds.length === 0) {
        this.logger.debug('No active jobs to check')
        return
      }

      const leases = normalizeHash(leasesRaw) || {}
      const now = Date.now()
      const failReason = 'Job stalled and exceeded maximum stalled job retries'

      const chunkSize = 50
      for (let i = 0; i < activeIds.length; i += chunkSize) {
        if (fromTimer && this.stopped) break
        const batchIds = activeIds.slice(i, i + chunkSize)
        const hydrated = await Promise.all(batchIds.map(id => this.queue.getJob(id)))

        for (let idx = 0; idx < batchIds.length; idx++) {
          if (fromTimer && this.stopped) break
          const jobId = batchIds[idx]
          const job = hydrated[idx]

          if (!job) {
            // Clean orphan ID from active/active-leases via stalledRecover's EXISTS guard
            await scriptLoader.execCommand(
              this.queue.redisClient,
              'stalledRecover',
              [
                this.queue.getKey('active'),
                this.queue.getKey('waiting'),
                this.queue.getKey('failed'),
                this.queue.getJobKey(jobId),
                this.queue.getKey('active-leases'),
                this.queue.getKey('prioritized'),
                `${this.queue.getJobKey(jobId)}:logs`,
                this.queue.getKey('priority-seq'),
                this.queue.getKey('finished'),
              ],
              [jobId, now.toString(), this.maxRetries.toString(), now.toString(), failReason, '0', '', '1'],
            )
            continue
          }

          const lease = Number(job.opts?.lease) > 0 ? Number(job.opts.lease) : this.queue.stalledThreshold
          let leaseTs: number | undefined
          const rawLease = leases[jobId]
          if (rawLease) {
            const sep = rawLease.indexOf(':')
            const parsedTs = Number(sep === -1 ? rawLease : rawLease.slice(0, sep))
            if (Number.isFinite(parsedTs)) leaseTs = parsedTs
          }

          let lastSeen = job.heartbeatAt
          if (leaseTs !== undefined && (lastSeen === undefined || leaseTs > lastSeen)) {
            lastSeen = leaseTs
          }
          if (lastSeen === undefined) {
            lastSeen = job.processedOn
          }

          if (lastSeen !== undefined && now - lastSeen < lease) {
            continue
          }

          const cutoff = now - lease
          const removeMode = encodeRemoveMode(job.opts.removeOnFail)
          const rawOutcome = await scriptLoader.execCommand(
            this.queue.redisClient,
            'stalledRecover',
            [
              this.queue.getKey('active'),
              this.queue.getKey('waiting'),
              this.queue.getKey('failed'),
              this.queue.getJobKey(job.id),
              this.queue.getKey('active-leases'),
              this.queue.getKey('prioritized'),
              `${this.queue.getJobKey(job.id)}:logs`,
              this.queue.getKey('priority-seq'),
              this.queue.getKey('finished'),
            ],
            [
              job.id,
              cutoff.toString(),
              this.maxRetries.toString(),
              now.toString(),
              failReason,
              removeMode,
              priorityArg(job.opts.priority),
              '1',
            ],
          )

          const outcome = Array.isArray(rawOutcome) ? Number(rawOutcome[0]) : Number(rawOutcome)
          const evictedIds = Array.isArray(rawOutcome) ? rawOutcome.slice(1).map(String) : []

          if (evictedIds.length > 0) {
            const delKeys: string[] = []
            for (const eid of evictedIds) {
              const k = this.queue.getJobKey(eid)
              delKeys.push(k, `${k}:dependents`, `${k}:logs`, `${k}:pending-deps`)
            }
            await this.queue.redisClient.send('UNLINK', delKeys).catch(() =>
              this.queue.redisClient.send('DEL', delKeys).catch(() => {}),
            )
          }

          if (outcome === 1) {
            this.logger.info(`Moved stalled job ${job.id} back to waiting queue for retry`)
            this.queue.events?.emitJobStalled(job.id)
            this.queue.wakeWorker()
          }
          else if (outcome === 2) {
            this.logger.warn(`Stalled job ${job.id} exceeded max stalled retries, moved to failed`)
            job.finishedOn = now
            job.failedReason = failReason
            job.attemptsMade += 1
            job.stalledCount += 1
            await this.queue.releaseHeldIds(job)
            await recordBatchOutcome(job, true)
            this.queue.events?.emitJobFailed(job.id, new Error(failReason))
            await releaseDependents(job, failReason)
            await afterFailure(job, new Error(failReason), this.logger)
          }
        }
      }
    }
    catch (error) {
      this.logger.error(`Error checking stalled jobs: ${(error as Error).message}`)
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop()
  }
}

export { StalledJobChecker }
