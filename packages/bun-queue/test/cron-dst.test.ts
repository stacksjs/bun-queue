import { describe, expect, it } from 'bun:test'
import { CronScheduler, MemoryStore, Queue } from '../src'

const scheduler = new CronScheduler(new Queue('dst', { driver: 'memory', memory: { store: new MemoryStore() }, logLevel: 'silent' }))

/** All runs from `from` until before `to`. */
function runs(expression: string, timezone: string | undefined, from: string, to: string): string[] {
  const schedule = scheduler.parseCronExpression(expression)
  const found: string[] = []
  let now = new Date(Date.parse(from) - 1)
  while (true) {
    const next = scheduler.getNextExecutionTime(schedule, now, timezone)
    if (!next || next >= new Date(to)) return found
    found.push(next.toISOString().slice(5, 16))
    now = next
  }
}

describe('cron schedules when clocks change', () => {
  it('run frequent schedules evenly through a fall-back', () => {
    for (const [zone, day] of [['America/New_York', '2025-11-02'], ['Europe/Berlin', '2025-10-26'], ['Australia/Lord_Howe', '2025-04-05']]) {
      const start = `${day}T00:00:00Z`
      const end = new Date(Date.parse(start) + 86_400_000).toISOString()
      expect(runs('*/10 * * * *', zone, start, end).length).toBe(144)
      expect(runs('*/10 * * * *', zone, start, end)).toEqual(runs('*/10 * * * *', undefined, start, end))
    }
    expect(runs('0 * * * *', 'America/New_York', '2025-11-02T04:00:00Z', '2025-11-02T09:00:00Z'))
      .toEqual(['11-02T04:00', '11-02T05:00', '11-02T06:00', '11-02T07:00', '11-02T08:00'])
  })

  it('run frequent schedules evenly through a spring-forward', () => {
    expect(runs('*/30 * * * *', 'America/New_York', '2026-03-08T06:00:00Z', '2026-03-08T08:30:00Z'))
      .toEqual(['03-08T06:00', '03-08T06:30', '03-08T07:00', '03-08T07:30', '03-08T08:00'])
  })

  it('make up for a skipped time right after the change, once', () => {
    expect(runs('30 2 * * *', 'America/New_York', '2026-03-07T00:00:00Z', '2026-03-10T00:00:00Z'))
      .toEqual(['03-07T07:30', '03-08T07:00', '03-09T06:30'])
    expect(runs('*/15 2 * * *', 'Europe/Berlin', '2026-03-29T00:00:00Z', '2026-03-29T23:00:00Z')).toEqual(['03-29T01:00'])
    // 03:00 is a run of its own already
    expect(runs('30 2,3 * * *', 'Europe/Berlin', '2026-03-29T00:00:00Z', '2026-03-29T23:00:00Z')).toEqual(['03-29T01:00', '03-29T01:30'])
    expect(runs('0 2,3 * * *', 'Europe/Berlin', '2026-03-29T00:00:00Z', '2026-03-29T23:00:00Z')).toEqual(['03-29T01:00'])
  })

  it('agree with a search minute by minute', () => {
    const format = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
    const matches: string[] = []
    for (let t = Date.parse('2025-11-01T00:00:00Z'); t < Date.parse('2025-11-04T00:00:00Z'); t += 60_000) {
      const [hour, minute] = format.format(t).split(':').map(Number)
      if ([0, 1, 5].includes(hour) && minute % 20 === 0) matches.push(new Date(t).toISOString().slice(5, 16))
    }
    expect(runs('*/20 0,1,5 * * *', 'America/New_York', '2025-11-01T00:00:00Z', '2025-11-04T00:00:00Z')).toEqual(matches)
  })

  it('find far and impossible times', () => {
    expect(runs('0 12 29 2 *', 'Europe/London', '2026-03-01T00:00:00Z', '2033-01-01T00:00:00Z')).toEqual(['02-29T12:00', '02-29T12:00'])
    expect(runs('0 12 1 7 *', 'Europe/London', '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z')).toEqual(['07-01T11:00'])
  })
})
