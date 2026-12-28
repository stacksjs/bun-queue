import type { Queue } from './queue'
import { createLogger } from './logger'
import { normalizeHash, toError } from './utils'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const FLUSH_DELAY_MS = 5000

/**
 * What is stored: one hash per `span`, holding a counter for each `step` in it. Long
 * ranges use the hourly counters, so reading 30 days takes 31 small hashes.
 */
const RESOLUTIONS = [
  { name: 'minutes', step: MINUTE, span: HOUR, keep: 25 * HOUR },
  { name: 'hours', step: HOUR, span: DAY, keep: 32 * DAY },
]

export interface HistoryPoint {
  /** Start of the interval (ms since epoch). */
  time: number
  completed: number
  failed: number
  /** Average time a job took in ms, or null if none finished. */
  avgDuration: number | null
}

export interface HistoryOptions {
  /** How far to look back in ms; up to 32 days are kept. */
  range: number
  /** Length of one interval in ms: whole minutes for a range up to 24 hours, else whole hours. */
  interval: number
}

/** Counters are named `<index of the step>:<c|f|d|n>`: completed, failed, summed duration, durations summed. */
type Counters = Map<string, Map<string, number>>

/**
 * Records how many jobs finish, for every process that uses the queue. Counts are collected
 * in memory and written every few seconds, so finishing a job costs nothing extra.
 */
export class MetricsHistory {
  private readonly queue: Queue<any>
  private readonly logger = createLogger('metrics')
  private pending: Counters = new Map()
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(queue: Queue<any>) {
    this.queue = queue
    this.logger.setLevel(queue.getLogLevel())
  }

  record(outcome: 'completed' | 'failed', finishedAt: number, duration?: number): void {
    for (const { name, step, span } of RESOLUTIONS) {
      const key = this.getKey(name, Math.floor(finishedAt / span))
      const index = Math.floor(finishedAt % span / step)
      const counters = this.pending.get(key) ?? new Map<string, number>()
      this.pending.set(key, counters)
      const add = (field: string, amount: number): void => {
        counters.set(`${index}:${field}`, (counters.get(`${index}:${field}`) ?? 0) + amount)
      }
      add(outcome === 'completed' ? 'c' : 'f', 1)
      if (duration !== undefined) {
        add('d', Math.max(0, Math.round(duration)))
        add('n', 1)
      }
    }
    if (!this.timer) {
      this.timer = setTimeout(() => { void this.flush() }, FLUSH_DELAY_MS)
      this.timer.unref()
    }
  }

  /** Write what was recorded so far. */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const { redisClient } = this.queue
    const writing = this.pending
    this.pending = new Map()
    try {
      await Promise.all([...writing].flatMap(([key, counters]) => {
        const { keep } = RESOLUTIONS.find(({ name }) => key.startsWith(this.getKey(name, '')))!
        return [
          ...[...counters].map(([field, amount]) => redisClient.send('HINCRBY', [key, field, String(amount)])),
          redisClient.send('EXPIRE', [key, String(keep / 1000)]),
        ]
      }))
    }
    catch (err) {
      this.logger.warn(`Could not write the metrics history of queue ${this.queue.name}: ${toError(err).message}`)
    }
  }

  /** Forget what was not written yet, because the queue's data was deleted. */
  discard(): void {
    this.pending.clear()
  }

  /** Read consecutive intervals up to now, oldest first. */
  async read({ range, interval }: HistoryOptions): Promise<HistoryPoint[]> {
    const { name, step, span } = RESOLUTIONS[range <= DAY ? 0 : 1]
    if (!(interval > 0) || interval % step !== 0 || range % interval !== 0 || range > 32 * DAY) {
      throw new Error(`Invalid history: ${range} ms in intervals of ${interval} ms`)
    }
    const end = (Math.floor(Date.now() / step) + 1) * step
    const start = end - range
    const totals = Array.from({ length: range / interval }, () => ({ c: 0, f: 0, d: 0, n: 0 }))

    const periods = Array.from({ length: Math.floor((end - 1) / span) - Math.floor(start / span) + 1 }, (_, i) => Math.floor(start / span) + i)
    await Promise.all(periods.map(async (period) => {
      const key = this.getKey(name, period)
      const pending = [...this.pending.get(key) ?? []]
      const stored = normalizeHash(await this.queue.redisClient.send('HGETALL', [key])) ?? {}
      for (const [counter, amount] of [...Object.entries(stored), ...pending]) {
        const [index, field] = counter.split(':')
        const total = totals[Math.floor((period * span + Number(index) * step - start) / interval)]
        if (total) total[field as keyof typeof total] += Number(amount)
      }
    }))

    return totals.map(({ c, f, d, n }, i) => ({
      time: start + i * interval,
      completed: c,
      failed: f,
      avgDuration: n > 0 ? d / n : null,
    }))
  }

  private getKey(resolution: string, period: number | string): string {
    return this.queue.getKey(`metrics:${resolution}:${period}`)
  }
}
