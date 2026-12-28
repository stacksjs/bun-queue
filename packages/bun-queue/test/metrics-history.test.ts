import { expect, it, setSystemTime } from 'bun:test'
import { describeBackends } from './backends'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const sum = (points: Array<{ completed: number, failed: number }>): [number, number] =>
  [points.reduce((n, p) => n + p.completed, 0), points.reduce((n, p) => n + p.failed, 0)]

describeBackends('metrics history', ({ queue }) => {
  it('counts what finished when, across processes', async () => {
    const worker = queue('history')
    const start = Date.now()
    try {
      // 30 hours ago, 90 minutes ago and now
      for (const [ago, completed, failed] of [[30 * HOUR, 3, 0], [90 * MINUTE, 2, 1], [0, 1, 1]]) {
        setSystemTime(start - ago)
        for (let i = 0; i < completed; i++) await (await worker.add({})).moveToCompleted('ok')
        for (let i = 0; i < failed; i++) await (await worker.add({})).moveToFailed(new Error('broken'))
      }
    }
    finally {
      setSystemTime()
    }

    const lastHour = await worker.getMetricsHistory({ range: HOUR, interval: MINUTE })
    expect(lastHour.length).toBe(60)
    expect(sum(lastHour)).toEqual([1, 1])
    expect(lastHour.at(-1)!.time).toBeLessThanOrEqual(Date.now())
    expect(sum(await worker.getMetricsHistory({ range: DAY, interval: HOUR }))).toEqual([3, 2])
    const week = await worker.getMetricsHistory({ range: 7 * DAY, interval: 6 * HOUR })
    expect(week.length).toBe(28)
    expect(sum(week)).toEqual([6, 2])

    // What this instance has not written yet is unknown to others, and counted once after that
    const viewer = queue('history')
    await (worker as any).history.flush()
    for (const reader of [worker, viewer]) {
      expect(sum(await reader.getMetricsHistory({ range: 30 * DAY, interval: DAY }))).toEqual([6, 2])
    }
  })

  it('averages how long jobs took', async () => {
    const q = queue('durations')
    q.process(2, async (job) => { await Bun.sleep(job.data.ms) })
    const jobs = await q.addBulk([{ data: { ms: 20 } }, { data: { ms: 60 } }])
    await Promise.all(jobs.map(job => job.waitUntilFinished(3000)))
    const [point] = await q.getMetricsHistory({ range: HOUR, interval: HOUR })
    expect(point.completed).toBe(2)
    expect(point.avgDuration).toBeGreaterThanOrEqual(39)
    expect(point.avgDuration).toBeLessThan(200)
  })

  it('writes the rest when the queue closes, and starts over after a wipe', async () => {
    const q = queue('closing')
    await (await q.add({})).moveToCompleted('ok')
    await q.empty()
    await (await q.add({})).moveToCompleted('ok')
    const viewer = queue('closing')
    await viewer.ensureReady()
    await q.close()
    expect(sum(await viewer.getMetricsHistory({ range: HOUR, interval: HOUR }))).toEqual([1, 0])
  })

  it('records nothing when turned off, and rejects intervals it has no data for', async () => {
    const q = queue('quiet', { metrics: { persistToRedis: false } })
    await (await q.add({})).moveToCompleted('ok')
    expect(sum(await q.getMetricsHistory({ range: HOUR, interval: HOUR }))).toEqual([0, 0])
    for (const options of [{ range: HOUR, interval: 1000 }, { range: 2 * DAY, interval: MINUTE }, { range: HOUR, interval: 0 }, { range: 60 * DAY, interval: DAY }]) {
      await expect(q.getMetricsHistory(options)).rejects.toThrow('Invalid history')
    }
  })
})
