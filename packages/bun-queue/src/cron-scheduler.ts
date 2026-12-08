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
  cronExpression?: string
  /** Fixed repeat interval in milliseconds (alternative to `cronExpression`). */
  every?: number
  timezone?: string
  data: T
  startDate?: Date | number
  endDate?: Date | number
  limit?: number
  /** Stop recurring if a run fails permanently (default: false — keeps schedule alive). */
  stopOnFailure?: boolean
  /** Allow overlapping runs if the previous occurrence is still pending/active (default: true). */
  allowOverlap?: boolean
}

export interface CronScheduleInfo {
  id: string
  cronExpression: string
  every?: number
  timezone?: string
  active: boolean
  paused: boolean
  count: number
  limit?: number
  endDate?: number
  lastJobId?: string
  nextRunAt?: number
  allowOverlap?: boolean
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

function tzOffsetMsAt(utcMs: number, timezone: string): number {
  const w = getWallClockInTimezone(utcMs, timezone)
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, 0, 0) - utcMs
}

/**
 * Convert a wall-clock time in `timezone` into ALL valid UTC epoch timestamps (ms),
 * returning:
 * - 0 timestamps for DST spring-forward nonexistent gaps
 * - 1 timestamp for normal wall-clock times
 * - 2 sorted timestamps for DST fall-back ambiguous repeated hours (both UTC- and UTC+ zones)
 */
function wallClockToUtcCandidates(
  wall: Omit<WallClockParts, 'dayOfWeek'>,
  timezone?: string,
): number[] {
  const naiveUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0)
  if (!timezone) return [naiveUtc]

  // Probe surrounding offsets to discover both pre- and post-DST offsets across any transition
  const probeTimes = [
    naiveUtc - 18 * 3600_000,
    naiveUtc - 3 * 3600_000,
    naiveUtc,
    naiveUtc + 3 * 3600_000,
    naiveUtc + 18 * 3600_000,
  ]
  const offsets = new Set<number>()
  for (const t of probeTimes) {
    offsets.add(tzOffsetMsAt(t, timezone))
  }

  const validCandidates = new Set<number>()
  for (const offset of offsets) {
    const candidate = naiveUtc - offset
    const check = getWallClockInTimezone(candidate, timezone)
    if (
      check.year === wall.year
      && check.month === wall.month
      && check.day === wall.day
      && check.hour === wall.hour
      && check.minute === wall.minute
    ) {
      validCandidates.add(candidate)
    }
  }

  return Array.from(validCandidates).sort((a, b) => a - b)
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
   * Schedule a recurring cron or fixed-interval (`every`) job.
   */
  async schedule<T = any>(options: CronJobOptions<T>): Promise<string> {
    const scheduleId = options.jobId || generateId()
    const cronExpression = options.cronExpression?.trim() || ''
    const every = options.every
    const limit = options.limit
    const startMs = toEpochMs(options.startDate)
    const endMs = toEpochMs(options.endDate)
    const allowOverlap = options.allowOverlap !== false

    if (!cronExpression && !(typeof every === 'number' && Number.isFinite(every) && every > 0)) {
      throw new Error('Cron schedule requires either a valid cronExpression or a positive every interval (ms)')
    }
    if (limit !== undefined && limit <= 0) {
      throw new Error('Cron job limit must be greater than 0')
    }

    const schedule = cronExpression ? this.parseCronExpression(cronExpression) : null
    const validTz = options.timezone ? validateTimezone(options.timezone) : undefined
    if (options.timezone && !validTz) {
      this.logger.warn(`Invalid timezone "${options.timezone}", falling back to UTC`)
    }

    const nowMs = Date.now()
    let nextRunMs: number

    if (schedule) {
      const minRunMs = startMs !== undefined && startMs > nowMs ? startMs : nowMs
      const searchFromMs = startMs !== undefined && startMs > nowMs ? startMs - 1 : nowMs
      const nextRun = this.getNextExecutionTime(schedule, new Date(searchFromMs), validTz, minRunMs)
      if (!nextRun) {
        throw new Error(`Could not compute next execution time for cron expression: ${cronExpression}`)
      }
      nextRunMs = nextRun.getTime()
    }
    else {
      nextRunMs = startMs !== undefined && startMs > nowMs ? startMs : nowMs + every!
    }

    if (endMs !== undefined && nextRunMs > endMs) {
      throw new Error(`Next execution time (${new Date(nextRunMs).toISOString()}) exceeds endDate`)
    }

    // If re-scheduling an existing scheduleId, clean up BOTH the root job AND previous `:run:N`
    const scheduleKey = this.getScheduleKey(scheduleId)
    if (options.jobId) {
      const prevLastJobId = await this.queue.redisClient.send('HGET', [scheduleKey, 'lastJobId']) as string | null
      if (await this.queue.redisClient.exists(this.queue.getJobKey(scheduleId))) {
        await this.queue.removeJob(scheduleId)
      }
      if (prevLastJobId && prevLastJobId !== scheduleId) {
        await this.queue.removeJob(prevLastJobId)
      }
    }

    const persistedJobOptions: Omit<JobOptions, 'jobId' | 'delay' | 'repeat'> = {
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
    }

    // Store full schedule metadata & persistent index in Redis
    await this.queue.redisClient.send('HSET', [
      scheduleKey,
      'id',
      scheduleId,
      'cronExpression',
      cronExpression,
      'every',
      every !== undefined ? String(every) : '',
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
      String(nextRunMs),
      'lastJobId',
      scheduleId,
      'data',
      JSON.stringify(options.data ?? null),
      'jobOptions',
      JSON.stringify(persistedJobOptions),
      'stopOnFailure',
      options.stopOnFailure ? '1' : '0',
      'allowOverlap',
      allowOverlap ? '1' : '0',
    ])
    await this.queue.redisClient.send('SADD', [this.getSchedulesSetKey(), scheduleId])
    this.activeSchedules.add(scheduleId)

    const jobOptions: JobOptions = {
      ...persistedJobOptions,
      jobId: scheduleId,
      delay: Math.max(0, nextRunMs - nowMs),
      repeat: {
        cron: cronExpression || undefined,
        every: every || undefined,
        tz: validTz,
        startDate: startMs,
        endDate: endMs,
        limit,
        count: 1,
        key: scheduleId,
      },
    }

    await this.queue.add(options.data, jobOptions)
    this.queue.events?.emitCronScheduled(scheduleId, nextRunMs)
    this.logger.info(`Scheduled cron job ${scheduleId} ("${cronExpression || `every ${every}ms`}"), next run at ${new Date(nextRunMs).toISOString()}`)
    return scheduleId
  }

  /**
   * Called by Queue after a repeatable job finishes to schedule its next occurrence.
   * Supports both registered CronScheduler schedules (honoring pause/unschedule/stopOnFailure)
   * AND ad-hoc `queue.add(data, { repeat: { cron | every } })` jobs.
   */
  async scheduleNextOccurrence(job: Job<any>): Promise<string | null> {
    const repeat = job.opts.repeat
    if (!repeat) return null

    const scheduleId = repeat.key || this.extractScheduleId(job.id)
    const scheduleKey = this.getScheduleKey(scheduleId)

    const rawMeta = await this.queue.redisClient.send('HGETALL', [scheduleKey])
    const meta = normalizeHash(rawMeta)

    // Registered schedules (tagged with `repeat.key`) MUST be active and not paused.
    // Ad-hoc `queue.add(data, { repeat: { cron | every } })` without `repeat.key` recurs automatically.
    if (repeat.key) {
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
      if (meta) {
        await this.queue.redisClient.send('DEL', [scheduleKey])
        await this.queue.redisClient.send('SREM', [this.getSchedulesSetKey(), scheduleId])
        this.activeSchedules.delete(scheduleId)
      }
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
      if (meta) {
        await this.queue.redisClient.send('DEL', [scheduleKey])
        await this.queue.redisClient.send('SREM', [this.getSchedulesSetKey(), scheduleId])
        this.activeSchedules.delete(scheduleId)
      }
      return null
    }

    // Re-check active/paused right before enqueuing to prevent TOCTOU zombie resurrection on concurrent unschedule
    if (repeat.key) {
      const [stillActive, stillPaused] = await this.queue.redisClient.send('HMGET', [scheduleKey, 'active', 'paused']) as Array<string | null>
      if (stillActive !== '1' || stillPaused === '1') {
        return null
      }
    }

    const nextCount = currentCount + 1
    const nextJobId = `${scheduleId}:run:${nextCount}`

    if (meta) {
      // If allowOverlap is false and previous lastJobId is a different job still active/waiting, skip duplicate
      if (meta.allowOverlap === '0' && meta.lastJobId && meta.lastJobId !== job.id) {
        const existingLast = await this.queue.getJob(meta.lastJobId)
        if (existingLast && !existingLast.finishedOn) {
          return null
        }
      }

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

    // Post-enqueue fence: if schedule was unscheduled/paused mid-flight, clean up the newly added occurrence
    if (repeat.key) {
      const [stillActive, stillPaused] = await this.queue.redisClient.send('HMGET', [scheduleKey, 'active', 'paused']) as Array<string | null>
      if (stillActive !== '1' || stillPaused === '1') {
        await this.queue.removeJob(nextJob.id).catch(() => {})
        return null
      }
    }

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
      every: meta.every ? Number.parseInt(meta.every, 10) : undefined,
      timezone: meta.timezone || undefined,
      active: meta.active === '1',
      paused: meta.paused === '1',
      count: Number.parseInt(meta.count || '0', 10) || 0,
      limit: meta.limit ? Number.parseInt(meta.limit, 10) : undefined,
      endDate: meta.endDate ? Number.parseInt(meta.endDate, 10) : undefined,
      lastJobId: meta.lastJobId || undefined,
      nextRunAt: meta.nextRunAt ? Number.parseInt(meta.nextRunAt, 10) : undefined,
      allowOverlap: meta.allowOverlap !== '0',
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
   * Resume a paused schedule and enqueue its next execution (restoring persisted jobOptions,
   * limit, endDate, and every/cron settings). No-ops and returns false if not currently paused.
   */
  async resumeSchedule(scheduleId: string): Promise<boolean> {
    const id = this.extractScheduleId(scheduleId)
    const key = this.getScheduleKey(id)
    const raw = await this.queue.redisClient.send('HGETALL', [key])
    const meta = normalizeHash(raw)
    if (!meta || meta.active !== '1' || meta.paused !== '1') return false

    const nowMs = Date.now()
    const every = meta.every ? Number.parseInt(meta.every, 10) : undefined
    let nextRunMs: number | null = null

    if (meta.cronExpression) {
      const parsed = this.parseCronExpression(meta.cronExpression)
      const nextRun = this.getNextExecutionTime(parsed, new Date(nowMs), meta.timezone || undefined)
      nextRunMs = nextRun ? nextRun.getTime() : null
    }
    else if (every && every > 0) {
      nextRunMs = nowMs + every
    }
    if (nextRunMs === null) return false

    const endDate = meta.endDate ? Number.parseInt(meta.endDate, 10) : undefined
    if (endDate !== undefined && nextRunMs > endDate) {
      return false
    }

    const limit = meta.limit ? Number.parseInt(meta.limit, 10) : undefined
    const nextCount = (Number.parseInt(meta.count || '0', 10) || 0) + 1
    if (limit !== undefined && nextCount > limit) {
      return false
    }

    const nextJobId = `${id}:run:${nextCount}`
    let data: any = {}
    let persistedOpts: Partial<JobOptions> = {}
    try {
      data = meta.data ? JSON.parse(meta.data) : {}
    }
    catch {
      data = {}
    }
    try {
      persistedOpts = meta.jobOptions ? JSON.parse(meta.jobOptions) : {}
    }
    catch {
      persistedOpts = {}
    }

    await this.queue.redisClient.send('HSET', [
      key,
      'paused',
      '0',
      'lastJobId',
      nextJobId,
      'nextRunAt',
      String(nextRunMs),
    ])

    await this.queue.add(data, {
      ...persistedOpts,
      jobId: nextJobId,
      delay: Math.max(0, nextRunMs - nowMs),
      repeat: {
        cron: meta.cronExpression || undefined,
        every,
        tz: meta.timezone || undefined,
        limit,
        endDate,
        count: nextCount,
        key: id,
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
    let persistedOpts: Partial<JobOptions> = {}
    try {
      data = meta.data ? JSON.parse(meta.data) : {}
    }
    catch {
      data = {}
    }
    try {
      persistedOpts = meta.jobOptions ? JSON.parse(meta.jobOptions) : {}
    }
    catch {
      persistedOpts = {}
    }
    const { delay: _ignoredDelay, repeat: _ignoredRepeat, jobId: _ignoredJobId, ...cleanOpts } = persistedOpts
    const job = await this.queue.add(data, { ...cleanOpts, delay: 0 })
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
    const rawDow = this.parseField(replaceNamedTokens(parts[4], DOW_NAMES), 0, 7, true)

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

  private parseField(field: string, min: number, max: number, allowDowWrap = false): number[] | null {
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
        if (rangeStart < min || rangeEnd > max) {
          throw new Error(`Range out of bounds in cron expression: "${rawPart}"`)
        }
        if (rangeStart > rangeEnd) {
          if (allowDowWrap) {
            // Support wrap-around weekday ranges like MON-SUN (1-0), FRI-SUN (5-0), SAT-MON (6-1)
            const endWrapped = rangeEnd === 0 ? 7 : rangeEnd + 7
            for (let i = rangeStart; i <= endWrapped; i += step) {
              values.add(i % 7)
            }
            continue
          }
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
   * in the target timezone, using POSIX DOM-OR-DOW semantics and complete DST spring-forward
   * and fall-back handling.
   */
  getNextExecutionTime(schedule: CronSchedule, now: Date, timezone?: string, minUtcMs?: number): Date | null {
    const floorMs = minUtcMs !== undefined ? Math.max(now.getTime(), minUtcMs) : now.getTime()
    const startUtc = new Date(now.getTime())
    startUtc.setUTCSeconds(0, 0)
    let startProbeMs = startUtc.getTime() + 60000

    // On DST fall-back nights (offset decreases within the next 4 hours), rewind the wall-clock
    // scan start by the DST shift so repeated local times (e.g. 01:30 EST after 01:30 EDT) are never skipped.
    if (timezone) {
      const offNow = tzOffsetMsAt(startProbeMs, timezone)
      const offLater = tzOffsetMsAt(startProbeMs + 4 * 3600_000, timezone)
      if (offLater < offNow) {
        const shift = offNow - offLater
        startProbeMs -= shift
      }
    }

    const startWall = getWallClockInTimezone(startProbeMs, timezone)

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

      const candidates = wallClockToUtcCandidates({ year, month, day, hour, minute }, timezone)
      const matchedUtc = candidates.find(utcMs =>
        utcMs >= floorMs && (minUtcMs !== undefined || utcMs > now.getTime()),
      )
      if (matchedUtc === undefined) {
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

      return new Date(matchedUtc)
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

  [Symbol.dispose](): void {
    this.stopAll()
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
