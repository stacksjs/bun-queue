import type { Queue } from './queue'
import type { LogLevel } from './types'
import { scriptLoader } from './commands'
import { createLogger } from './logger'

class StalledJobChecker {
  private readonly queue: Queue
  private readonly logger = createLogger('stalled')
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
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

    this.logger.info(`Starting stalled job checker for queue ${this.queue.name}`)

    this.timer = setInterval(() => {
      if (!this.running || this.inFlight) return
      const run = this.checkStalledJobs().finally(() => {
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
   * Check for stalled jobs and recover or fail them atomically.
   */
  async checkStalledJobs(): Promise<void> {
    try {
      this.logger.debug(`Checking for stalled jobs in queue ${this.queue.name}`)

      const activeJobs = await this.queue.getJobs('active')
      if (activeJobs.length === 0) {
        this.logger.debug('No active jobs to check')
        return
      }

      const now = Date.now()
      const failReason = 'Job stalled and exceeded maximum stalled job retries'

      for (const job of activeJobs) {
        if (!this.running && this.timer !== null) break

        const lease = Number(job.opts?.lease) > 0 ? Number(job.opts.lease) : this.queue.stalledThreshold
        const lastSeen = job.heartbeatAt ?? job.processedOn
        if (lastSeen && now - lastSeen < lease)
          continue

        const cutoff = now - lease
        const outcome = Number(await scriptLoader.execCommand(
          this.queue.redisClient,
          'stalledRecover',
          [
            this.queue.getKey('active'),
            this.queue.getKey('waiting'),
            this.queue.getKey('failed'),
            this.queue.getJobKey(job.id),
            this.queue.getKey('active-leases'),
          ],
          [
            job.id,
            cutoff.toString(),
            this.maxRetries.toString(),
            now.toString(),
            failReason,
          ],
        ))

        if (outcome === 1) {
          this.logger.info(`Moved stalled job ${job.id} back to waiting queue for retry`)
          this.queue.events?.emitJobStalled(job.id)
        }
        else if (outcome === 2) {
          this.logger.warn(`Stalled job ${job.id} exceeded max stalled retries, moved to failed`)
          this.queue.events?.emitJobFailed(job.id, new Error(failReason))

          const useDeadLetter = job.opts.deadLetter !== undefined
            ? (typeof job.opts.deadLetter === 'object' ? job.opts.deadLetter.enabled !== false : Boolean(job.opts.deadLetter))
            : Boolean(this.queue.getDefaultDeadLetterOptions()?.enabled)

          if (useDeadLetter) {
            await this.queue.moveToDeadLetter(job.id, failReason).catch(() => {})
          }
        }
      }
    }
    catch (error) {
      this.logger.error(`Error checking stalled jobs: ${(error as Error).message}`)
    }
  }
}

export { StalledJobChecker }
