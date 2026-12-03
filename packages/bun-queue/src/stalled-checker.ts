import type { Queue } from './queue'
import { createLogger } from './logger'

class StalledJobChecker {
  private readonly queue: Queue
  private readonly logger = createLogger()
  private timer: NodeJS.Timeout | null = null
  private running = false
  private readonly interval: number
  private readonly maxRetries: number

  constructor(queue: Queue, interval?: number, maxRetries?: number) {
    this.queue = queue
    this.interval = interval || 30000 // Default: check every 30 seconds
    this.maxRetries = maxRetries || 3 // Default: retry stalled jobs up to 3 times
    this.logger.debug(`Stalled job checker created for queue ${queue.name}`)
  }

  /**
   * Start the stalled job checker
   */
  start(): void {
    if (this.running)
      return
    this.running = true

    this.logger.info(`Starting stalled job checker for queue ${this.queue.name}`)

    // Schedule the first check after one interval. Starting an untracked
    // asynchronous check here lets close() shut Redis down underneath it,
    // which keeps reconnect timers alive after an otherwise clean shutdown.
    this.timer = setInterval(() => {
      if (this.running) void this.checkStalledJobs()
    }, this.interval)
  }

  /**
   * Stop the stalled job checker
   */
  stop(): void {
    if (!this.running)
      return
    this.running = false

    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }

    this.logger.info(`Stopped stalled job checker for queue ${this.queue.name}`)
  }

  /**
   * Check for stalled jobs
   */
  private async checkStalledJobs(): Promise<void> {
    try {
      this.logger.debug(`Checking for stalled jobs in queue ${this.queue.name}`)

      // Get all active jobs
      const activeJobs = await this.queue.getJobs('active')

      if (activeJobs.length === 0) {
        this.logger.debug('No active jobs to check')
        return
      }

      const now = Date.now()

      // Check each active job
      for (const job of activeJobs) {
        // A job is stalled when its worker has not proved it alive within its
        // lease. This used to be a fixed 10 seconds since the job STARTED, with
        // nothing renewing it, so every job longer than 10 seconds was handed
        // to a second worker while the first was still running it.
        const lease = Number(job.opts?.lease) > 0 ? Number(job.opts.lease) : this.queue.stalledThreshold
        const lastSeen = job.heartbeatAt ?? job.processedOn ?? job.timestamp
        if (lastSeen && now - lastSeen < lease)
          continue

        this.logger.warn(`Found stalled job ${job.id} in queue ${this.queue.name}`)

        // Check if we should retry this job
        if (job.attemptsMade < this.maxRetries) {
          // Move the job back to the waiting queue for retry, but only if it
          // is still active and has not heartbeated since it was read: a
          // worker that beats in between keeps its job.
          const lua = `
            local seen = redis.call('HGET', KEYS[3], 'heartbeatAt') or redis.call('HGET', KEYS[3], 'processedOn')
            if seen and tonumber(seen) > tonumber(ARGV[2]) then return 0 end
            if redis.call('LREM', KEYS[1], 0, ARGV[1]) == 0 then return 0 end
            redis.call('LPUSH', KEYS[2], ARGV[1])
            return 1
          `
          const moved = await this.queue.redisClient.send('EVAL', [
            lua, '3',
            this.queue.getKey('active'),
            this.queue.getKey('waiting'),
            this.queue.getJobKey(job.id),
            job.id,
            String(now - lease),
          ])
          if (Number(moved) !== 1)
            continue

          this.logger.info(`Moved stalled job ${job.id} back to waiting queue for retry`)

          // If a job is stalled, the worker didn't have a chance to increment the attemptsMade counter
          // So we need to update it manually
          const jobKey = this.queue.getJobKey(job.id)
          const attemptsMade = job.attemptsMade + 1
          await this.queue.redisClient.send('HSET', [jobKey, 'attemptsMade', attemptsMade.toString()])

          // Also emit a stalled event if we have access to the event emitter
          if (this.queue.events) {
            this.queue.events.emitJobStalled(job.id)
          }
        }
        else {
          this.logger.warn(`Stalled job ${job.id} has reached max retries, moving to failed`)

          // Move the job to the failed queue
          const err = new Error('Job stalled and exceeded maximum stalled job retries')
          await job.moveToFailed(err, 'Job stalled and exceeded maximum stalled job retries')
        }
      }
    }
    catch (error) {
      this.logger.error(`Error checking stalled jobs: ${(error as Error).message}`)
    }
  }
}

export { StalledJobChecker }
