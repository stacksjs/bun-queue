export interface MetricsSummary {
  throughputPerMinute: number
  /** Average time a job took in ms, or null if none finished. */
  avgLatency: number | null
  /** Percentage of the finished jobs that failed, or null if none finished. */
  errorRate: number | null
}

export interface MetricsData {
  /** Length of one interval in ms. */
  interval: number
  /** Start of each interval (ms since epoch). */
  timestamps: number[]
  /** Jobs that finished in each interval. */
  throughput: number[]
  latency: Array<number | null>
  errorRate: Array<number | null>
  /** The same over the whole time range. */
  summary: MetricsSummary
}

export interface MetricsPoint {
  time: string
  value: number
}

export interface ThroughputData {
  throughput: Array<{ label?: string; time?: string; value?: number; count?: number }>
}
