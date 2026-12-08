import type { Job } from './job'
import type { Queue } from './queue'
import type { JobOptions } from './types'
import { createLogger } from './logger'
import { generateId, normalizeHash, toError } from './utils'

export interface CronSchedule {
  minute: number[] | null
  hour: number[] | null
  dayOfMonth: number[] | null
  month: number[] | null
  dayOfWeek: number[] | null
}

export interface CronJobOptions<T = any> extends Omit<JobOptions, 'repeat'> {
  cronExpression: string
  timezone?: string
  data: T
  startDate?: Date | number
  endDate?: Date | number
  limit?: number
  /** Stop recurring if a run fails permanently (default: false — keeps schedule alive). */
  stopOnFailure?: boolean
}

export interface CronScheduleInfo {
  id: string
  cronExpression: string
  timezone?: string
  active: boolean
  paused: boolean
  count: number
  limit?: number
  endDate?: number
  lastJobId?: string
  nextRunAt?: number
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

const CRON_MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

const MONTH_NAMES: Record<string, string> = {
  JAN: '1',
  FEB: '2',
  MAR: '3',
  APR: '4',
  MAY: '5',
  JUN: '6',
  JUL: '7',
  AUG: '8',
  SEP: '9',
  OCT: '10',
  NOV: '11',
  DEC: '12',
}

const DOW_NAMES: Record<string, string> = {
  SUN: '0',
  MON: '1',
  TUE: '2',
  WED: '3',
  THU: '4',
  FRI: '5',
  SAT: '6',
}

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>()

function getTzFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = tzFormatterCache.get(timezone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    })
    tzFormatterCache.set(timezone, fmt)
  }
  return fmt
}

function replaceNamedTokens(field: string, map: Record<string, string>): string {
  return field.toUpperCase().replace(/[A-Z]{3}/g, token => map[token] ?? token)
}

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

  const parts = getTzFormatter(timezone).formatToParts(date)
  let year = 0
  let month = 0
  let day = 0
  let rawHour = 0
  let minute = 0

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (p.type === 'year') year = Number.parseInt(p.value, 10)
    else if (p.type === 'month') month = Number.parseInt(p.value, 10)
    else if (p.type === 'day') day = Number.parseInt(p.value, 10)
    else if (p.type === 'hour') rawHour = Number.parseInt(p.value, 10)
    else if (p.type === 'minute') minute = Number.parseInt(p.value, 10)
  }

  const hour = rawHour === 24 ? 0 : rawHour
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay()

  return { year, month, day, hour, minute, dayOfWeek }
}

/**
 * Convert a wall-clock time in `timezone` into a real UTC epoch timestamp (ms),
 * refining the timezone offset across DST boundaries and detecting spring-forward gaps.
 */
function wallClockToUtcMs(
  wall: Omit<WallClockParts, 'dayOfWeek'>,
  timezone?: string,
): { utcMs: number, valid: boolean } {
  const naiveUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0)
  if (!timezone) return { utcMs: naiveUtc, valid: true }

  let guess = naiveUtc
  for (let i = 0; i < 3; i++) {
    const actual = getWallClockInTimezone(guess, timezone)
    const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0, 0)
    const diff = naiveUtc - actualAsUtc
    if (diff === 0) return { utcMs: guess, valid: true }
    guess += diff
  }

  // Verify final wall-clock matches (returns valid=false for spring-forward nonexistent times)
  const check = getWallClockInTimezone(guess, timezone)
  const valid = check.year === wall.year
    && check.month === wall.month
    && check.day === wall.day
    && check.hour === wall.hour
    && check.minute === wall.minute
  return { utcMs: guess, valid }
}

function validateTimezone(timezone?: string): string | undefined {
  if (!timezone) return undefined
  try {
    getTzFormatter(timezone)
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
 * Recurring cron job scheduler supporting standard 5-field cron syntax, macros
 * (`@daily`, `@hourly`, `@weekly`, `@monthly`, `@yearly`), named months/weekdays,
 * cached IANA timezones, `startDate`, `endDate`, `limit`, pause/resume, and listing.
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
  async schedule<T = any>(options: CronJobOptions<T>): Promise<string> {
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
    // Ensure we never schedule earlier than `startMs` (even when startMs has non-zero seconds)
    const minRunMs = startMs !== undefined && startMs > nowMs ? startMs : nowMs
    const searchFromMs = startMs !== undefined && startMs > nowMs ? startMs - 1 : nowMs
    const nextRun = this.getNextExecutionTime(schedule, new Date(searchFromMs), validTz, minRunMs)

    if (!nextRun) {
      throw new Error(`Could not compute next execution time for cron expression: ${cronExpression}`)
    }

    if (endMs !== undefined && nextRun.getTime() > endMs) {
      throw new Error(`Next execution time (${nextRun.toISOString()}) exceeds endDate`)
    }

    // If re-scheduling an existing jobId, remove stale pending job first so new schedule takes effect
    if (options.jobId && await this.queue.redisClient.exists(this.queue.getJobKey(scheduleId))) {
      await this.queue.removeJob(scheduleId)
    }

    // Store schedule metadata & persistent index in Redis
    await this.queue.redisClient.send('HSET', [
      this.getScheduleKey(scheduleId),
      'id',
      scheduleId,
      'cronExpression',
      cronExpression,
      'timezone',
      validTz || '',
      'active',
      '1',
      'paused',
      '0',
      'count',
      '0',
      'limit',
      limit !== undefined ? String(limit) : '',
      'endDate',
      endMs !== undefined ? String(endMs) : '',
      'nextRunAt',
      String(nextRun.getTime()),
      'data',
      JSON.stringify(options.data ?? null),
      'stopOnFailure',
      options.stopOnFailure ? '1' : '0',
    ])
    await this.queue.redisClient.send('SADD', [this.getSchedulesSetKey(), scheduleId])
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
    this.queue.events?.emitCronScheduled(scheduleId, nextRun.getTime())
    this.logger.info(`Scheduled cron job ${scheduleId} ("${cronExpression}"), next run at ${nextRun.toISOString()}`)
    return scheduleId
  }

  /**
   * Called by Queue after a repeatable job finishes to schedule its next occurrence.
   * Requires `active === '1'` (never resurrects an unscheduled or paused cron).
   */
  async scheduleNextOccurrence(job: Job<any>): Promise<string | null> {
    const repeat = job.opts.repeat
    if (!repeat) return null

    const scheduleId = this.extractScheduleId(job.id)
    const scheduleKey = this.getScheduleKey(scheduleId)

    const rawMeta = await this.queue.redisClient.send('HGETALL', [scheduleKey])
    const meta = normalizeHash(rawMeta)

    // For cron schedules registered via schedule(), require active === '1' & not paused.
    // For ad-hoc `queue.add(..., { repeat: { every } })` without a cron hash, still allow recurrence.
    if (repeat.cron) {
      if (!meta || meta.active !== '1' || meta.paused === '1') {
        return null
      }
      if (job.failedReason && meta.stopOnFailure === '1') {
        await this.unschedule(scheduleId)
        return null
      }
    }
    else if (meta && (meta.active !== '1' || meta.paused === '1')) {
      return null
    }

    const currentCount = repeat.count ?? 1
    if (repeat.limit !== undefined && currentCount >= repeat.limit) {
      await this.queue.redisClient.send('DEL', [scheduleKey])
      await this.queue.redisClient.send('SREM', [this.getSchedulesSetKey(), scheduleId])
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
      await this.queue.redisClient.send('SREM', [this.getSchedulesSetKey(), scheduleId])
      this.activeSchedules.delete(scheduleId)
      return null
    }

    const nextCount = currentCount + 1
    const nextJobId = `${scheduleId}:run:${nextCount}`

    if (meta) {
      await this.queue.redisClient.send('HSET', [
        scheduleKey,
        'count',
        String(currentCount),
        'lastJobId',
        nextJobId,
        'nextRunAt',
        String(nextRunMs),
      ])
    }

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
    this.queue.events?.emitCronScheduled(scheduleId, nextRunMs)
    return nextJob.id
  }

  /**
   * List all persistent cron schedules registered on this queue.
   */
  async listSchedules(): Promise<CronScheduleInfo[]> {
    const ids = await this.queue.redisClient.send('SMEMBERS', [this.getSchedulesSetKey()]) as string[]
    if (!ids || ids.length === 0) return []
    const infos = await Promise.all(ids.map(id => this.getSchedule(id)))
    return infos.filter((s): s is CronScheduleInfo => s !== null)
  }

  /**
   * Get metadata for a specific cron schedule.
   */
  async getSchedule(scheduleId: string): Promise<CronScheduleInfo | null> {
    const id = this.extractScheduleId(scheduleId)
    const raw = await this.queue.redisClient.send('HGETALL', [this.getScheduleKey(id)])
    const meta = normalizeHash(raw)
    if (!meta) return null

    return {
      id,
      cronExpression: meta.cronExpression || '',
      timezone: meta.timezone || undefined,
      active: meta.active === '1',
      paused: meta.paused === '1',
      count: Number.parseInt(meta.count || '0', 10) || 0,
      limit: meta.limit ? Number.parseInt(meta.limit, 10) : undefined,
      endDate: meta.endDate ? Number.parseInt(meta.endDate, 10) : undefined,
      lastJobId: meta.lastJobId || undefined,
      nextRunAt: meta.nextRunAt ? Number.parseInt(meta.nextRunAt, 10) : undefined,
    }
  }

  /**
   * Pause a recurring schedule (stops future occurrences without deleting metadata).
   */
  async pauseSchedule(scheduleId: string): Promise<boolean> {
    const id = this.extractScheduleId(scheduleId)
    const key = this.getScheduleKey(id)
    if (!(await this.queue.redisClient.exists(key))) return false
    const lastJobId = await this.queue.redisClient.send('HGET', [key, 'lastJobId']) as string | null
    await this.queue.redisClient.send('HSET', [key, 'paused', '1'])
    await this.queue.removeJob(id)
    if (lastJobId && lastJobId !== id) {
      await this.queue.removeJob(lastJobId)
    }
    return true
  }

  /**
   * Resume a paused schedule and enqueue its next execution.
   */
  async resumeSchedule(scheduleId: string): Promise<boolean> {
    const id = this.extractScheduleId(scheduleId)
    const key = this.getScheduleKey(id)
    const raw = await this.queue.redisClient.send('HGETALL', [key])
    const meta = normalizeHash(raw)
    if (!meta || meta.active !== '1') return false

    const parsed = this.parseCronExpression(meta.cronExpression)
    const nowMs = Date.now()
    const nextRun = this.getNextExecutionTime(parsed, new Date(nowMs), meta.timezone || undefined)
    if (!nextRun) return false

    const nextCount = (Number.parseInt(meta.count || '0', 10) || 0) + 1
    const nextJobId = `${id}:run:${nextCount}`
    let data: any = {}
    try {
      data = meta.data ? JSON.parse(meta.data) : {}
    }
    catch {
      data = {}
    }

    await this.queue.redisClient.send('HSET', [
      key,
      'paused',
      '0',
      'lastJobId',
      nextJobId,
      'nextRunAt',
      String(nextRun.getTime()),
    ])

    await this.queue.add(data, {
      jobId: nextJobId,
      delay: Math.max(0, nextRun.getTime() - nowMs),
      repeat: {
        cron: meta.cronExpression,
        tz: meta.timezone || undefined,
        limit: meta.limit ? Number.parseInt(meta.limit, 10) : undefined,
        endDate: meta.endDate ? Number.parseInt(meta.endDate, 10) : undefined,
        count: nextCount,
      },
    })
    return true
  }

  /**
   * Immediately trigger a one-off run of a scheduled cron job without disrupting its schedule.
   */
  async triggerNow(scheduleId: string): Promise<string | null> {
    const id = this.extractScheduleId(scheduleId)
    const raw = await this.queue.redisClient.send('HGETALL', [this.getScheduleKey(id)])
    const meta = normalizeHash(raw)
    if (!meta) return null

    let data: any = {}
    try {
      data = meta.data ? JSON.parse(meta.data) : {}
    }
    catch {
      data = {}
    }
    const job = await this.queue.add(data)
    return job.id
  }

  /**
   * Parse a 5-field standard cron expression or macro (`@daily`, `@hourly`, etc.),
   * with support for named months (`JAN-DEC`) and weekdays (`SUN-SAT`).
   */
  parseCronExpression(expression: string): CronSchedule {
    const trimmed = expression.trim()
    const expanded = CRON_MACROS[trimmed.toLowerCase()] ?? trimmed
    const parts = expanded.split(/\s+/)
    if (parts.length !== 5) {
      throw new Error(`Invalid cron expression: "${expression}". Must have 5 parts or a valid macro.`)
    }

    const dayOfMonth = this.parseField(parts[2], 1, 31)
    const month = this.parseField(replaceNamedTokens(parts[3], MONTH_NAMES), 1, 12)
    const rawDow = this.parseField(replaceNamedTokens(parts[4], DOW_NAMES), 0, 7)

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
   * Compute the next UTC execution `Date` strictly after `now` (and >= `minUtcMs` if specified)
   * in the target timezone, using POSIX DOM-OR-DOW semantics and DST gap verification.
   */
  getNextExecutionTime(schedule: CronSchedule, now: Date, timezone?: string, minUtcMs?: number): Date | null {
    const floorMs = minUtcMs !== undefined ? Math.max(now.getTime(), minUtcMs) : now.getTime()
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

      const resolved = wallClockToUtcMs({ year, month, day, hour, minute }, timezone)
      if (!resolved.valid || resolved.utcMs < floorMs || (minUtcMs === undefined && resolved.utcMs <= now.getTime())) {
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

      return new Date(resolved.utcMs)
    }

    return null
  }

  /**
   * Unschedule a cron job by ID, removing the schedule record, index entry, and any pending job.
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

      await this.queue.redisClient.send('DEL', [scheduleKey])
      await this.queue.redisClient.send('SREM', [this.getSchedulesSetKey(), scheduleId])
      await this.queue.removeJob(jobId)
      if (lastJobId && lastJobId !== jobId) {
        await this.queue.removeJob(lastJobId)
      }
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

  private getSchedulesSetKey(): string {
    return `${this.queue.keyPrefix}:cron:schedules`
  }

  private getScheduleKey(scheduleId: string): string {
    return `${this.queue.keyPrefix}:cron:${scheduleId}`
  }

  private extractScheduleId(jobId: string): string {
    const idx = jobId.indexOf(':run:')
    return idx === -1 ? jobId : jobId.slice(0, idx)
  }
}
