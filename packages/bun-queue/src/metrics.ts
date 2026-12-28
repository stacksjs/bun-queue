import type { Queue } from './queue'
import { createLogger } from './logger'
import { toError } from './utils'

export interface LatencyStats {
  avg: number
  min: number
  max: number
  p50: number
  p95: number
  p99: number
  count: number
}

export interface MetricsData {
  completed: number[]
  failed: number[]
  active: number[]
  waiting: number[]
  delayed: number[]
  timestamps: number[]
  completedDelta: number[]
  failedDelta: number[]
  avgLatencyHistory: number[]
  added: number
  totalCompleted: number
  totalFailed: number
  processedRate: number
  errorRate: number
  processingTime: LatencyStats
  waitTime: LatencyStats
  timestamp: number
}

function computeLatencyStats(samples: number[]): LatencyStats {
  if (samples.length === 0) {
    return { avg: 0, min: 0, max: 0, p50: 0, p95: 0, p99: 0, count: 0 }
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const count = sorted.length
  let sum = 0
  for (let i = 0; i < count; i++) sum += sorted[i]
  const pick = (p: number): number => {
    const idx = Math.min(count - 1, Math.max(0, Math.ceil((p / 100) * count) - 1))
    return Math.round(sorted[idx] * 100) / 100
  }
  return {
    avg: Math.round((sum / count) * 100) / 100,
    min: sorted[0],
    max: sorted[count - 1],
    p50: pick(50),
    p95: pick(95),
    p99: pick(99),
    count,
  }
}

function escapePrometheusLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

export class Metrics {
  private readonly queue: Queue
  private readonly logger = createLogger('metrics')
  private intervalId: ReturnType<typeof setInterval> | null = null
  private inFlight = false
  private readonly collectInterval: number
  private readonly maxDataPoints = 100
  private readonly maxLatencySamples = 500
  private lastSampleTimestamp = Date.now()
  private completedSinceLastSample = 0
  private failedSinceLastSample = 0
  private lastCumulativeCompleted: number | null = null
  private lastCumulativeFailed: number | null = null
  private processingSamples: number[] = []
  private waitSamples: number[] = []
  private intervalLatencySum = 0
  private intervalLatencyCount = 0
  private totalDurationSum = 0
  private totalDurationCount = 0

  private metrics: MetricsData = {
    completed: [],
    failed: [],
    active: [],
    waiting: [],
    delayed: [],
    timestamps: [],
    completedDelta: [],
    failedDelta: [],
    avgLatencyHistory: [],
    added: 0,
    totalCompleted: 0,
    totalFailed: 0,
    processedRate: 0,
    errorRate: 0,
    processingTime: { avg: 0, min: 0, max: 0, p50: 0, p95: 0, p99: 0, count: 0 },
    waitTime: { avg: 0, min: 0, max: 0, p50: 0, p95: 0, p99: 0, count: 0 },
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

  reset(): void {
    this.lastSampleTimestamp = Date.now()
    this.completedSinceLastSample = 0
    this.failedSinceLastSample = 0
    this.lastCumulativeCompleted = null
    this.lastCumulativeFailed = null
    this.processingSamples = []
    this.waitSamples = []
    this.intervalLatencySum = 0
    this.intervalLatencyCount = 0
    this.totalDurationSum = 0
    this.totalDurationCount = 0
    this.metrics = {
      completed: [],
      failed: [],
      active: [],
      waiting: [],
      delayed: [],
      timestamps: [],
      completedDelta: [],
      failedDelta: [],
      avgLatencyHistory: [],
      added: 0,
      totalCompleted: 0,
      totalFailed: 0,
      processedRate: 0,
      errorRate: 0,
      processingTime: { avg: 0, min: 0, max: 0, p50: 0, p95: 0, p99: 0, count: 0 },
      waitTime: { avg: 0, min: 0, max: 0, p50: 0, p95: 0, p99: 0, count: 0 },
      timestamp: Date.now(),
    }
  }

  /**
   * Collect current queue counts, delta throughput (jobs/min), error rate, and latency quantiles.
   */
  async collectMetrics(): Promise<void> {
    try {
      const counts = await this.queue.getJobCounts()
      const now = Date.now()
      const elapsedMs = now - this.lastSampleTimestamp

      const completedCountDelta = this.lastCumulativeCompleted !== null
        ? Math.max(0, counts.completed - this.lastCumulativeCompleted)
        : 0
      const failedCountDelta = this.lastCumulativeFailed !== null
        ? Math.max(0, counts.failed - this.lastCumulativeFailed)
        : 0

      const deltaCompleted = Math.max(this.completedSinceLastSample, completedCountDelta)
      const deltaFailed = Math.max(this.failedSinceLastSample, failedCountDelta)
      const deltaProcessed = deltaCompleted + deltaFailed
      const intervalAvgLatency = this.intervalLatencyCount > 0
        ? Math.round((this.intervalLatencySum / this.intervalLatencyCount) * 100) / 100
        : this.metrics.processingTime.avg

      // Store newest sample at index 0 (bounded to maxDataPoints)
      this.metrics.completed.unshift(counts.completed)
      this.metrics.failed.unshift(counts.failed)
      this.metrics.active.unshift(counts.active)
      this.metrics.waiting.unshift(counts.waiting)
      this.metrics.delayed.unshift(counts.delayed)
      this.metrics.timestamps.unshift(now)
      this.metrics.completedDelta.unshift(deltaCompleted)
      this.metrics.failedDelta.unshift(deltaFailed)
      this.metrics.avgLatencyHistory.unshift(intervalAvgLatency)

      if (this.metrics.completed.length > this.maxDataPoints) {
        this.metrics.completed.length = this.maxDataPoints
        this.metrics.failed.length = this.maxDataPoints
        this.metrics.active.length = this.maxDataPoints
        this.metrics.waiting.length = this.maxDataPoints
        this.metrics.delayed.length = this.maxDataPoints
        this.metrics.timestamps.length = this.maxDataPoints
        this.metrics.completedDelta.length = this.maxDataPoints
        this.metrics.failedDelta.length = this.maxDataPoints
        this.metrics.avgLatencyHistory.length = this.maxDataPoints
      }

      // Avoid wildly inflated startup spikes when getMetrics() is called <100ms after init
      if (elapsedMs >= 100 && deltaProcessed > 0) {
        const elapsedMinutes = elapsedMs / 60000
        this.metrics.processedRate = Math.round((deltaProcessed / elapsedMinutes) * 100) / 100
      }
      else if (deltaProcessed === 0) {
        this.metrics.processedRate = 0
      }

      const totalObserved = this.metrics.totalCompleted + this.metrics.totalFailed
      const fallbackTotal = counts.completed + counts.failed
      this.metrics.errorRate = totalObserved > 0
        ? Math.round((this.metrics.totalFailed / totalObserved) * 10000) / 10000
        : (fallbackTotal > 0 ? Math.round((counts.failed / fallbackTotal) * 10000) / 10000 : 0)

      this.metrics.processingTime = computeLatencyStats(this.processingSamples)
      this.metrics.waitTime = computeLatencyStats(this.waitSamples)
      this.metrics.timestamp = now

      this.completedSinceLastSample = 0
      this.failedSinceLastSample = 0
      this.intervalLatencySum = 0
      this.intervalLatencyCount = 0
      this.lastCumulativeCompleted = counts.completed
      this.lastCumulativeFailed = counts.failed
      this.lastSampleTimestamp = now
    }
    catch (err) {
      this.logger.error(`Error collecting metrics for queue ${this.queue.name}: ${toError(err).message}`)
    }
  }

  trackJobAdded(): void {
    this.metrics.added += 1
  }

  trackJobCompleted(durationMs?: number, waitMs?: number): void {
    this.completedSinceLastSample += 1
    this.metrics.totalCompleted += 1
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) {
      this.recordProcessingSample(durationMs)
    }
    if (waitMs !== undefined && Number.isFinite(waitMs) && waitMs >= 0) {
      this.recordWaitSample(waitMs)
    }
  }

  trackJobFailed(durationMs?: number): void {
    this.failedSinceLastSample += 1
    this.metrics.totalFailed += 1
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) {
      this.recordProcessingSample(durationMs)
    }
  }

  private recordProcessingSample(durationMs: number): void {
    this.processingSamples.push(durationMs)
    if (this.processingSamples.length > this.maxLatencySamples) {
      this.processingSamples.shift()
    }
    this.intervalLatencySum += durationMs
    this.intervalLatencyCount += 1
    this.totalDurationSum += durationMs
    this.totalDurationCount += 1
  }

  private recordWaitSample(waitMs: number): void {
    this.waitSamples.push(waitMs)
    if (this.waitSamples.length > this.maxLatencySamples) {
      this.waitSamples.shift()
    }
  }

  /**
   * Return a deep-copied snapshot of cached metrics without mutating the periodic
   * time-series history buffer. Pass `{ refresh: true }` to force a sample.
   */
  async getMetrics(options: { refresh?: boolean } = {}): Promise<MetricsData> {
    if (options.refresh || this.metrics.completed.length === 0) {
      await this.collectMetrics()
    }
    const processingTime = computeLatencyStats(this.processingSamples)
    const waitTime = computeLatencyStats(this.waitSamples)
    return {
      completed: [...this.metrics.completed],
      failed: [...this.metrics.failed],
      active: [...this.metrics.active],
      waiting: [...this.metrics.waiting],
      delayed: [...this.metrics.delayed],
      timestamps: [...this.metrics.timestamps],
      completedDelta: [...this.metrics.completedDelta],
      failedDelta: [...this.metrics.failedDelta],
      avgLatencyHistory: [...this.metrics.avgLatencyHistory],
      added: this.metrics.added,
      totalCompleted: this.metrics.totalCompleted,
      totalFailed: this.metrics.totalFailed,
      processedRate: this.metrics.processedRate,
      errorRate: this.metrics.errorRate,
      processingTime,
      waitTime,
      timestamp: this.metrics.timestamp,
    }
  }

  /**
   * Persist the latest metrics snapshot to Redis so external processes/dashboards can read it.
   */
  async persistToRedis(ttlSeconds = 3600): Promise<void> {
    const snap = await this.getMetrics()
    const key = `${this.queue.keyPrefix}:metrics:snapshot`
    const payload = JSON.stringify(snap)
    if (ttlSeconds > 0) {
      await this.queue.redisClient.send('SET', [key, payload, 'EX', Math.ceil(ttlSeconds).toString()])
    }
    else {
      await this.queue.redisClient.send('SET', [key, payload])
    }
  }

  /**
   * Load the last persisted metrics snapshot from Redis.
   */
  async loadFromRedis(): Promise<MetricsData | null> {
    const key = `${this.queue.keyPrefix}:metrics:snapshot`
    const raw = await this.queue.redisClient.get(key)
    if (!raw) return null
    try {
      return JSON.parse(raw) as MetricsData
    }
    catch {
      return null
    }
  }

  /**
   * Export current queue metrics in Prometheus text exposition format (0.0.4)
   * without mutating the periodic time-series history buffer.
   */
  async toPrometheus(metricPrefix = 'bun_queue'): Promise<string> {
    const counts = await this.queue.getJobCounts()
    const processingTime = computeLatencyStats(this.processingSamples)
    const qLabel = `queue="${escapePrometheusLabel(this.queue.name)}"`
    const durationSum = Math.round(this.totalDurationSum * 100) / 100
    const lines = [
      `# HELP ${metricPrefix}_jobs_waiting Number of waiting jobs in the queue.`,
      `# TYPE ${metricPrefix}_jobs_waiting gauge`,
      `${metricPrefix}_jobs_waiting{${qLabel}} ${counts.waiting}`,
      `# HELP ${metricPrefix}_jobs_active Number of active jobs in the queue.`,
      `# TYPE ${metricPrefix}_jobs_active gauge`,
      `${metricPrefix}_jobs_active{${qLabel}} ${counts.active}`,
      `# HELP ${metricPrefix}_jobs_delayed Number of delayed jobs in the queue.`,
      `# TYPE ${metricPrefix}_jobs_delayed gauge`,
      `${metricPrefix}_jobs_delayed{${qLabel}} ${counts.delayed}`,
      `# HELP ${metricPrefix}_jobs_blocked Number of jobs waiting for other jobs.`,
      `# TYPE ${metricPrefix}_jobs_blocked gauge`,
      `${metricPrefix}_jobs_blocked{${qLabel}} ${counts.blocked}`,
      `# HELP ${metricPrefix}_jobs_completed_total Total completed jobs observed.`,
      `# TYPE ${metricPrefix}_jobs_completed_total counter`,
      `${metricPrefix}_jobs_completed_total{${qLabel}} ${Math.max(this.metrics.totalCompleted, counts.completed)}`,
      `# HELP ${metricPrefix}_jobs_failed_total Total failed jobs observed.`,
      `# TYPE ${metricPrefix}_jobs_failed_total counter`,
      `${metricPrefix}_jobs_failed_total{${qLabel}} ${Math.max(this.metrics.totalFailed, counts.failed)}`,
      `# HELP ${metricPrefix}_jobs_added_total Total jobs added by this process.`,
      `# TYPE ${metricPrefix}_jobs_added_total counter`,
      `${metricPrefix}_jobs_added_total{${qLabel}} ${this.metrics.added}`,
      `# HELP ${metricPrefix}_processed_rate_per_minute Delta jobs processed per minute.`,
      `# TYPE ${metricPrefix}_processed_rate_per_minute gauge`,
      `${metricPrefix}_processed_rate_per_minute{${qLabel}} ${this.metrics.processedRate}`,
      `# HELP ${metricPrefix}_job_duration_ms Job processing duration quantiles in milliseconds.`,
      `# TYPE ${metricPrefix}_job_duration_ms summary`,
      `${metricPrefix}_job_duration_ms{${qLabel},quantile="0.5"} ${processingTime.p50}`,
      `${metricPrefix}_job_duration_ms{${qLabel},quantile="0.95"} ${processingTime.p95}`,
      `${metricPrefix}_job_duration_ms{${qLabel},quantile="0.99"} ${processingTime.p99}`,
      `${metricPrefix}_job_duration_ms_sum{${qLabel}} ${durationSum}`,
      `${metricPrefix}_job_duration_ms_count{${qLabel}} ${this.totalDurationCount}`,
    ]
    return `${lines.join('\n')}\n`
  }
}
