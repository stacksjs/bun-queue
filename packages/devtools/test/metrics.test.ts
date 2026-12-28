import { Queue } from '@stacksjs/bun-queue'
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import { countLabel, timeLabels } from '../functions/charts'
import { fetchDashboardStats, fetchMetrics, fetchQueueMetrics } from '../src/api'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const queues: Queue<any>[] = []

afterEach(async () => {
  setSystemTime()
  for (const queue of queues.splice(0)) await queue.close()
})

function open(name: string): Queue<any> {
  const queue = new Queue(name, { driver: 'memory', prefix: `metrics-${crypto.randomUUID()}`, logLevel: 'silent' })
  queues.push(queue)
  return queue
}

async function finish(queue: Queue<any>, completed: number, failed: number): Promise<void> {
  for (let i = 0; i < completed; i++) await (await queue.add({})).moveToCompleted('ok')
  for (let i = 0; i < failed; i++) await (await queue.add({})).moveToFailed(new Error('broken'))
}

const total = (values: number[]): number => values.reduce((sum, value) => sum + value, 0)

describe('metrics', () => {
  it('puts finished jobs at the time they finished', async () => {
    const [mail, video] = [open('mail'), open('video')]
    const now = Date.now()
    setSystemTime(now - 3 * HOUR)
    await finish(mail, 3, 1)
    setSystemTime(now)
    await finish(mail, 1, 0)
    await finish(video, 0, 1)

    const day = await fetchMetrics({ queues: [mail, video] }, '24h')
    expect(day.interval).toBe(HOUR)
    expect(day.timestamps.length).toBe(24)
    expect(day.timestamps.every((time, i) => i === 0 || time - day.timestamps[i - 1] === HOUR)).toBe(true)
    expect(day.throughput.at(-4)).toBe(4)
    expect(day.errorRate.at(-4)).toBe(25)
    expect(day.throughput.at(-1)).toBe(2)
    expect(day.errorRate.at(-1)).toBe(50)
    // Nothing finished then, which is not the same as no errors
    expect(day.errorRate.at(-2)).toBeNull()
    expect(day.summary.errorRate).toBe(33.33)

    const hour = await fetchMetrics({ queues: [mail, video] }, '1h', 'mail')
    expect(hour.interval).toBe(MINUTE)
    expect(total(hour.throughput)).toBe(1)
    expect((await fetchMetrics({ queues: [] }, '7d')).throughput.length).toBe(28)
    await expect(fetchMetrics({ queues: [mail] }, 'toString')).rejects.toThrow('Invalid timeRange')
  })

  it('reports rates per minute', async () => {
    const queue = open('rates')
    await finish(queue, 8, 2)
    const stats = await fetchDashboardStats({ queues: [queue] })
    // 10 jobs in the last 5 minutes
    expect(stats.throughputPerMinute).toBe(2)
    expect(stats.errorRate).toBe(20)
    const [metrics] = await fetchQueueMetrics({ queues: [queue] })
    expect(metrics.throughput).toBe(2)
    expect(metrics.errorRate).toBe(20)
  })
})

it('labels intervals', () => {
  expect([MINUTE, HOUR, 6 * HOUR, 24 * HOUR].map(countLabel)).toEqual(['Jobs per minute', 'Jobs per hour', 'Jobs per 6 hours', 'Jobs per day'])
  const noon = new Date(2026, 0, 5, 12).getTime()
  expect(timeLabels([noon], HOUR)[0]).toContain('12')
  expect(timeLabels([noon], 24 * HOUR)[0]).toContain('5')
})
