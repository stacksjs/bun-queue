import type { Queue } from './queue'
import { createLogger } from './logger'
import { toError } from './utils'

export interface MetricsData {
  completed: number[]
  failed: number[]
  active: number[]
  waiting: number[]
  delayed: number[]
  added: number
  processedRate: number
  timestamp: number
}

export class Metrics {
  private readonly queue: Queue
  private readonly logger = createLogger('metrics')
  private intervalId: ReturnType<typeof setInterval> | null = null
  private inFlight = false
  private readonly collectInterval: number
  private readonly maxDataPoints = 100
  private lastSampleTimestamp = Date.now()
  private processedSinceLastSample = 0
  private lastCumulativeProcessed: number | null = null
  private metrics: MetricsData = {
    completed: [],
    failed: [],
    active: [],
    waiting: [],
    delayed: [],
    added: 0,
    processedRate: 0,
    timestamp: Date.now(),
  }

  constructor(queue: Queue, collectInterval = 30000) {
    this.queue = queue
    this.collectInterval = Number.isFinite(collectInterval) && collectInterval > 0 ? collectInterval : 30000
    if ('getLogLevel' in queue && typeof queue.getLogLevel === 'function') {
      this.logger.setLevel(queue.getLogLevel())
    }
    this.start()
  }

  start(): void {
    if (this.intervalId !== null)
      return

    this.intervalId = setInterval(() => {
      if (this.inFlight) return
      this.inFlight = true
      void this.collectMetrics().finally(() => {
        this.inFlight = false
      })
    }, this.collectInterval)

    if (typeof this.intervalId.unref === 'function') {
      this.intervalId.unref()
    }
  }

  stop(): void {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId)
      this.intervalId = null
    }
  }

  /**
   * Collect current queue counts and compute delta-based throughput (jobs/min).
   */
  async collectMetrics(): Promise<void> {
    try {
      const counts = await this.queue.getJobCounts()
      const now = Date.now()
      const elapsedMs = Math.max(1, now - this.lastSampleTimestamp)
      const elapsedMinutes = elapsedMs / 60000

      // Store newest sample at index 0 (bounded to maxDataPoints)
      this.metrics.completed.unshift(counts.completed)
      this.metrics.failed.unshift(counts.failed)
      this.metrics.active.unshift(counts.active)
      this.metrics.waiting.unshift(counts.waiting)
      this.metrics.delayed.unshift(counts.delayed)

      if (this.metrics.completed.length > this.maxDataPoints) {
        this.metrics.completed.length = this.maxDataPoints
        this.metrics.failed.length = this.maxDataPoints
        this.metrics.active.length = this.maxDataPoints
        this.metrics.waiting.length = this.maxDataPoints
        this.metrics.delayed.length = this.maxDataPoints
      }

      // Compute true delta throughput instead of cumulative totals
      const cumulative = counts.completed + counts.failed
      const counterDelta = this.processedSinceLastSample
      const countDelta = this.lastCumulativeProcessed !== null
        ? Math.max(0, cumulative - this.lastCumulativeProcessed)
        : 0
      const deltaProcessed = Math.max(counterDelta, countDelta)

      this.metrics.processedRate = Math.round((deltaProcessed / elapsedMinutes) * 100) / 100
      this.metrics.timestamp = now
      this.processedSinceLastSample = 0
      this.lastCumulativeProcessed = cumulative
      this.lastSampleTimestamp = now
    }
    catch (err) {
      this.logger.error(`Error collecting metrics for queue ${this.queue.name}: ${toError(err).message}`)
    }
  }

  trackJobAdded(): void {
    this.metrics.added += 1
  }

  trackJobCompleted(): void {
    this.processedSinceLastSample += 1
  }

  trackJobFailed(): void {
    this.processedSinceLastSample += 1
  }

  /**
   * Return a deep-copied snapshot of cached metrics without mutating the periodic
   * time-series history buffer. Pass `{ refresh: true }` to force a sample.
   */
  async getMetrics(options: { refresh?: boolean } = {}): Promise<MetricsData> {
    if (options.refresh || this.metrics.completed.length === 0) {
      await this.collectMetrics()
    }
    return {
      completed: [...this.metrics.completed],
      failed: [...this.metrics.failed],
      active: [...this.metrics.active],
      waiting: [...this.metrics.waiting],
      delayed: [...this.metrics.delayed],
      added: this.metrics.added,
      processedRate: this.metrics.processedRate,
      timestamp: this.metrics.timestamp,
    }
  }
}
