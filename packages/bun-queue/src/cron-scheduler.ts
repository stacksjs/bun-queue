import type { Job } from './job'
import type { Queue } from './queue'
import type { JobOptions } from './types'
import { createLogger } from './logger'
import { generateId, toError } from './utils'

export interface CronSchedule {
  minute: number[] | null
  hour: number[] | null
  dayOfMonth: number[] | null
  month: number[] | null
  dayOfWeek: number[] | null
}

export interface CronJobOptions extends Omit<JobOptions, 'repeat'> {
  cronExpression: string
  timezone?: string
  data: any
  startDate?: Date | number
  endDate?: Date | number
  limit?: number
}

interface WallClockParts {
  year: number
  month: number // 1..12
  day: number // 1..31
  hour: number // 0..23
  minute: number // 0..59
  dayOfWeek: number // 0..6 (Sun=0)
}

const STRICT_INT = /^\d+$/

function daysInMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate()
}

function getWallClockInTimezone(epochMs: number, timezone?: string): WallClockParts {
  const date = new Date(epochMs)
  if (!timezone) {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      dayOfWeek: date.getUTCDay(),
    }
  }

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  })
  const parts = formatter.formatToParts(date)
  const read = (type: string): number => {
    const p = parts.find(item => item.type === type)
    return p ? Number.parseInt(p.value, 10) : 0
  }

  const year = read('year')
  const month = read('month')
  const day = read('day')
  const rawHour = read('hour')
  const hour = rawHour === 24 ? 0 : rawHour
  const minute = read('minute')
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay()

  return { year, month, day, hour, minute, dayOfWeek }
}

/**
 * Convert a wall-clock time in `timezone` into a real UTC epoch timestamp (ms),
 * refining the timezone offset across DST boundaries.
 */
function wallClockToUtcMs(wall: Omit<WallClockParts, 'dayOfWeek'>, timezone?: string): number {
  const naiveUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0)
  if (!timezone) return naiveUtc

  let guess = naiveUtc
  for (let i = 0; i < 3; i++) {
    const actual = getWallClockInTimezone(guess, timezone)
    const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0, 0)
    const diff = naiveUtc - actualAsUtc
    if (diff === 0) break
    guess += diff
  }
  return guess
}

function validateTimezone(timezone?: string): string | undefined {
  if (!timezone) return undefined
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return timezone
  }
  catch {
    return undefined
  }
}

function toEpochMs(d?: Date | number): number | undefined {
  if (d === undefined) return undefined
  return d instanceof Date ? d.getTime() : d
}

/**
 * Recurring cron job scheduler supporting standard 5-field cron syntax,
 * IANA timezones, `startDate`, `endDate`, and execution `limit`.
 */
export class CronScheduler {
  private readonly queue: Queue
  private readonly logger = createLogger('cron')
  private readonly activeSchedules = new Set<string>()

  constructor(queue: Queue) {
    this.queue = queue
    if ('getLogLevel' in queue && typeof queue.getLogLevel === 'function') {
      this.logger.setLevel(queue.getLogLevel())
    }
  }

  /**
   * Schedule a recurring cron job.
   */
  async schedule(options: CronJobOptions): Promise<string> {
    const scheduleId = options.jobId || generateId()
    const cronExpression = options.cronExpression
    const limit = options.limit
    const startMs = toEpochMs(options.startDate)
    const endMs = toEpochMs(options.endDate)

    if (limit !== undefined && limit <= 0) {
      throw new Error('Cron job limit must be greater than 0')
    }

    const schedule = this.parseCronExpression(cronExpression)
    const validTz = options.timezone ? validateTimezone(options.timezone) : undefined
    if (options.timezone && !validTz) {
      this.logger.warn(`Invalid timezone "${options.timezone}", falling back to UTC`)
    }

    const nowMs = Date.now()
    const baseMs = startMs !== undefined && startMs > nowMs ? startMs - 60000 : nowMs
    const nextRun = this.getNextExecutionTime(schedule, new Date(baseMs), validTz)

    if (!nextRun) {
      throw new Error(`Could not compute next execution time for cron expression: ${cronExpression}`)
    }

    if (endMs !== undefined && nextRun.getTime() > endMs) {
      throw new Error(`Next execution time (${nextRun.toISOString()}) exceeds endDate`)
    }

    // Store schedule metadata in Redis so unschedule() stops future occurrences across workers
    await this.queue.redisClient.send('HSET', [
      this.getScheduleKey(scheduleId),
      'cronExpression',
      cronExpression,
      'timezone',
      validTz || '',
      'active',
      '1',
      'count',
      '0',
      'limit',
      limit !== undefined ? String(limit) : '',
      'endDate',
      endMs !== undefined ? String(endMs) : '',
    ])
    this.activeSchedules.add(scheduleId)

    // Pick only JobOptions fields (avoid duplicating data/cronExpression inside job.opts)
    const jobOptions: JobOptions = {
      attempts: options.attempts,
      backoff: options.backoff,
      removeOnComplete: options.removeOnComplete,
      removeOnFail: options.removeOnFail,
      priority: options.priority,
      lifo: options.lifo,
      timeout: options.timeout,
      keepJobs: options.keepJobs,
      deadLetter: options.deadLetter,
      lease: options.lease,
      jobId: scheduleId,
      delay: Math.max(0, nextRun.getTime() - nowMs),
      repeat: {
        cron: cronExpression,
        tz: validTz,
        startDate: startMs,
        endDate: endMs,
        limit,
        count: 1,
      },
    }

    await this.queue.add(options.data, jobOptions)
    this.logger.info(`Scheduled cron job ${scheduleId} ("${cronExpression}"), next run at ${nextRun.toISOString()}`)
    return scheduleId
  }

  /**
   * Called by Queue after a repeatable job completes to schedule its next occurrence.
   */
  async scheduleNextOccurrence(job: Job<any>): Promise<string | null> {
    const repeat = job.opts.repeat
    if (!repeat) return null

    const scheduleId = this.extractScheduleId(job.id)
    const scheduleKey = this.getScheduleKey(scheduleId)

    // If explicitly unscheduled, stop recurring
    const active = await this.queue.redisClient.send('HGET', [scheduleKey, 'active'])
    if (active === '0') {
      return null
    }

    const currentCount = repeat.count ?? 1
    if (repeat.limit !== undefined && currentCount >= repeat.limit) {
      await this.queue.redisClient.send('DEL', [scheduleKey])
      this.activeSchedules.delete(scheduleId)
      return null
    }

    const nowMs = Date.now()
    let nextRunMs: number | null = null

    if (repeat.cron) {
      const parsed = this.parseCronExpression(repeat.cron)
      const next = this.getNextExecutionTime(parsed, new Date(nowMs), repeat.tz)
      nextRunMs = next ? next.getTime() : null
    }
    else if (repeat.every && repeat.every > 0) {
      nextRunMs = nowMs + repeat.every
    }

    if (nextRunMs === null) return null

    const endMs = toEpochMs(repeat.endDate)
    if (endMs !== undefined && nextRunMs > endMs) {
      await this.queue.redisClient.send('DEL', [scheduleKey])
      this.activeSchedules.delete(scheduleId)
      return null
    }

    const nextCount = currentCount + 1
    const nextJobId = `${scheduleId}:run:${nextCount}`

    await this.queue.redisClient.send('HSET', [scheduleKey, 'count', String(currentCount), 'lastJobId', nextJobId])

    const nextOpts: JobOptions = {
      ...job.opts,
      jobId: nextJobId,
      delay: Math.max(0, nextRunMs - nowMs),
      repeat: {
        ...repeat,
        count: nextCount,
      },
    }

    const nextJob = await this.queue.add(job.data, nextOpts)
    return nextJob.id
  }

  /**
   * Parse a 5-field standard cron expression (`min hour dom month dow`).
   */
  parseCronExpression(expression: string): CronSchedule {
    const parts = expression.trim().split(/\s+/)
    if (parts.length !== 5) {
      throw new Error(`Invalid cron expression: "${expression}". Must have 5 parts.`)
    }

    const dayOfMonth = this.parseField(parts[2], 1, 31)
    const month = this.parseField(parts[3], 1, 12)
    const rawDow = this.parseField(parts[4], 0, 7)

    // Normalize Sunday (7 -> 0)
    const dayOfWeek = rawDow === null
      ? null
      : Array.from(new Set(rawDow.map(d => (d === 7 ? 0 : d)))).sort((a, b) => a - b)

    // Reject impossible calendar combinations like Feb 30 or Apr 31
    if (month !== null && dayOfMonth !== null) {
      const maxDaysForMonths = month.map(m => (m === 2 ? 29 : daysInMonth(2024, m)))
      const canEverMatch = dayOfMonth.some(d => maxDaysForMonths.some(maxD => d <= maxD))
      if (!canEverMatch) {
        throw new Error(`Impossible date in cron expression: "${expression}"`)
      }
    }

    return {
      minute: this.parseField(parts[0], 0, 59),
      hour: this.parseField(parts[1], 0, 23),
      dayOfMonth,
      month,
      dayOfWeek,
    }
  }

  private parseField(field: string, min: number, max: number): number[] | null {
    if (field === '*') {
      return null
    }

    const values = new Set<number>()
    const commaParts = field.split(',')

    for (const rawPart of commaParts) {
      if (!rawPart) {
        throw new Error(`Empty segment in cron field: "${field}"`)
      }

      // Split step `/` FIRST so `1-10/2` and `*/5` both work properly
      const slashParts = rawPart.split('/')
      if (slashParts.length > 2) {
        throw new Error(`Invalid step syntax in cron expression: "${rawPart}"`)
      }

      const base = slashParts[0]
      let step = 1
      if (slashParts.length === 2) {
        if (!STRICT_INT.test(slashParts[1])) {
          throw new Error(`Invalid step in cron expression: "${rawPart}"`)
        }
        step = Number.parseInt(slashParts[1], 10)
        if (step <= 0) {
          throw new Error(`Step must be positive in cron expression: "${rawPart}"`)
        }
      }

      let rangeStart: number
      let rangeEnd: number

      if (base === '*') {
        rangeStart = min
        rangeEnd = max
      }
      else if (base.includes('-')) {
        const dashParts = base.split('-')
        if (dashParts.length !== 2 || !STRICT_INT.test(dashParts[0]) || !STRICT_INT.test(dashParts[1])) {
          throw new Error(`Invalid range in cron expression: "${rawPart}"`)
        }
        rangeStart = Number.parseInt(dashParts[0], 10)
        rangeEnd = Number.parseInt(dashParts[1], 10)
        if (rangeStart < min || rangeEnd > max || rangeStart > rangeEnd) {
          throw new Error(`Range out of bounds in cron expression: "${rawPart}"`)
        }
      }
      else {
        if (!STRICT_INT.test(base)) {
          throw new Error(`Invalid value in cron expression: "${rawPart}"`)
        }
        const single = Number.parseInt(base, 10)
        if (single < min || single > max) {
          throw new Error(`Value out of bounds in cron expression: "${rawPart}"`)
        }
        rangeStart = single
        rangeEnd = slashParts.length === 2 ? max : single
      }

      for (let i = rangeStart; i <= rangeEnd; i += step) {
        values.add(i)
      }
    }

    return Array.from(values).sort((a, b) => a - b)
  }

  /**
   * Compute the next UTC execution `Date` strictly after `now` in the target timezone.
   * Uses standard POSIX cron semantics (DOM OR DOW when both are restricted).
   */
  getNextExecutionTime(schedule: CronSchedule, now: Date, timezone?: string): Date | null {
    const startUtc = new Date(now.getTime())
    startUtc.setUTCSeconds(0, 0)
    const startWall = getWallClockInTimezone(startUtc.getTime() + 60000, timezone)

    let year = startWall.year
    let month = startWall.month
    let day = startWall.day
    let hour = startWall.hour
    let minute = startWall.minute

    const maxYear = year + 28 // Covers all leap-year / weekday cycles (e.g. Feb 29 on Monday)

    while (year <= maxYear) {
      // 1. Month
      if (schedule.month !== null && !schedule.month.includes(month)) {
        const nextMonth = schedule.month.find(m => m > month)
        if (nextMonth !== undefined) {
          month = nextMonth
        }
        else {
          year += 1
          month = schedule.month[0]
        }
        day = 1
        hour = 0
        minute = 0
        continue
      }

      // 2. Day of month & day of week (POSIX: OR if both restricted, AND if one is wildcard)
      const maxDay = daysInMonth(year, month)
      if (day > maxDay) {
        month += 1
        if (month > 12) {
          year += 1
          month = 1
        }
        day = 1
        hour = 0
        minute = 0
        continue
      }

      const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
      const domRestricted = schedule.dayOfMonth !== null
      const dowRestricted = schedule.dayOfWeek !== null
      let dayMatches: boolean

      if (domRestricted && dowRestricted) {
        dayMatches = schedule.dayOfMonth!.includes(day) || schedule.dayOfWeek!.includes(dow)
      }
      else if (domRestricted) {
        dayMatches = schedule.dayOfMonth!.includes(day)
      }
      else if (dowRestricted) {
        dayMatches = schedule.dayOfWeek!.includes(dow)
      }
      else {
        dayMatches = true
      }

      if (!dayMatches) {
        day += 1
        hour = 0
        minute = 0
        continue
      }

      // 3. Hour
      if (schedule.hour !== null && !schedule.hour.includes(hour)) {
        const nextHour = schedule.hour.find(h => h > hour)
        if (nextHour !== undefined) {
          hour = nextHour
          minute = 0
        }
        else {
          day += 1
          hour = 0
          minute = 0
        }
        continue
      }

      // 4. Minute
      if (schedule.minute !== null && !schedule.minute.includes(minute)) {
        const nextMinute = schedule.minute.find(m => m > minute)
        if (nextMinute !== undefined) {
          minute = nextMinute
        }
        else {
          hour += 1
          minute = 0
          if (hour > 23) {
            day += 1
            hour = 0
          }
        }
        continue
      }

      const utcMs = wallClockToUtcMs({ year, month, day, hour, minute }, timezone)
      if (utcMs <= now.getTime()) {
        minute += 1
        if (minute > 59) {
          minute = 0
          hour += 1
          if (hour > 23) {
            hour = 0
            day += 1
          }
        }
        continue
      }

      return new Date(utcMs)
    }

    return null
  }

  /**
   * Unschedule a cron job by ID, removing both the schedule record and any pending job.
   */
  async unschedule(jobId: string): Promise<boolean> {
    try {
      const scheduleId = this.extractScheduleId(jobId)
      const scheduleKey = this.getScheduleKey(scheduleId)
      const lastJobId = await this.queue.redisClient.send('HGET', [scheduleKey, 'lastJobId']) as string | null
      const existed = Boolean(
        await this.queue.redisClient.exists(scheduleKey)
        || await this.queue.redisClient.exists(this.queue.getJobKey(jobId)),
      )

      await this.queue.redisClient.send('HSET', [scheduleKey, 'active', '0'])
      await this.queue.removeJob(jobId)
      if (lastJobId && lastJobId !== jobId) {
        await this.queue.removeJob(lastJobId)
      }
      await this.queue.redisClient.send('DEL', [scheduleKey])
      this.activeSchedules.delete(scheduleId)

      this.logger.info(`Unscheduled cron job ${jobId}`)
      return existed
    }
    catch (error) {
      this.logger.error(`Error unscheduling cron job ${jobId}: ${toError(error).message}`)
      return false
    }
  }

  stopAll(): void {
    this.activeSchedules.clear()
  }

  private getScheduleKey(scheduleId: string): string {
    return `${this.queue.keyPrefix}:cron:${scheduleId}`
  }

  private extractScheduleId(jobId: string): string {
    const idx = jobId.indexOf(':run:')
    return idx === -1 ? jobId : jobId.slice(0, idx)
  }
}
