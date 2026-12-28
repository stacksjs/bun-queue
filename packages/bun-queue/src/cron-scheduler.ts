import type { Job } from './job'
import type { Queue } from './queue'
import type { JobOptions } from './types'
import { scriptLoader } from './commands'
import { createLogger } from './logger'
import { generateId, normalizeHash, toError } from './utils'

export interface CronSchedule {
  minute: number[] | null
  hour: number[] | null
  dayOfMonth: number[] | null
  month: number[] | null
  dayOfWeek: number[] | null
}

/** Options that tie a job to one submission, which a recurring schedule does not have. */
type SubmissionOption = 'delay' | 'dependsOn' | 'deduplication' | 'expiresAt'

export interface CronJobOptions<T = any> extends Omit<JobOptions, 'repeat' | SubmissionOption> {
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
  /**
   * Start a run even while the previous one is still running (default: true). When false,
   * the next run is planned only once the current one has finished.
   */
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

/** A schedule as stored in Redis; every run is created from it. */
interface ScheduleRecord {
  id: string
  cron: string
  every?: number
  timezone?: string
  active: boolean
  paused: boolean
  /** Runs planned before the current one. */
  count: number
  limit?: number
  endDate?: number
  /** Job id and time of the run that is pending, or running when `allowOverlap` is off. */
  currentJobId: string
  nextRunAt: number
  /** The run that last started; tells a run that finished from one that got lost. */
  startedJobId?: string
  data: any
  jobOptions: JobOptions
  stopOnFailure: boolean
  allowOverlap: boolean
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

function assertTimezone(timezone: string): void {
  try {
    getTzFormatter(timezone)
  }
  catch {
    throw new Error(`Invalid timezone: "${timezone}"`)
  }
}

function parseJson<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  }
  catch {
    return fallback
  }
}

function assertRecurringOptions(options: JobOptions): void {
  for (const name of ['dependsOn', 'deduplication', 'expiresAt'] as const) {
    if (options[name] !== undefined) {
      throw new Error(`"${name}" cannot be combined with a recurring schedule`)
    }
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

  constructor(queue: Queue) {
    this.queue = queue
    if ('getLogLevel' in queue && typeof queue.getLogLevel === 'function') {
      this.logger.setLevel(queue.getLogLevel())
    }
  }

  /**
   * Schedule a recurring cron or fixed-interval (`every`) job.
   *
   * Scheduling an existing `jobId` again updates it. With unchanged timing it keeps its
   * planned run and run count, so calling this on every startup never skips or delays a run.
   */
  async schedule<T = any>(options: CronJobOptions<T>): Promise<string> {
    const {
      jobId,
      cronExpression,
      every,
      timezone,
      data,
      startDate,
      endDate,
      limit,
      stopOnFailure,
      allowOverlap,
      ...jobOptions
    } = options
    const record = await this.register({
      id: jobId || generateId(),
      cron: cronExpression?.trim() || '',
      every,
      timezone,
      count: 0,
      limit,
      endDate: toEpochMs(endDate),
      data,
      jobOptions,
      stopOnFailure: Boolean(stopOnFailure),
      allowOverlap: allowOverlap !== false,
    }, toEpochMs(startDate))
    return record.id
  }

  /**
   * Register `queue.add(data, { repeat })` as a schedule and return its first run. Interval
   * schedules start right away; cron schedules wait for their first matching time.
   */
  async scheduleRepeat<T = any>(data: T, options: JobOptions): Promise<Job<T>> {
    const { repeat, jobId, delay, ...jobOptions } = options
    const { cron, every, tz, startDate, endDate, limit, count } = repeat!
    const now = Date.now()
    const earliest = now + (delay ?? 0)
    const record = await this.register({
      id: jobId || generateId(),
      cron: cron?.trim() || '',
      every,
      timezone: tz,
      count: Math.max(0, (count ?? 1) - 1),
      limit,
      endDate: toEpochMs(endDate),
      data,
      jobOptions,
      stopOnFailure: false,
      allowOverlap: true,
    }, Math.max(earliest, toEpochMs(startDate) ?? 0), now)
    return (await this.queue.getJob(record.currentJobId))!
  }

  private async register(
    input: Omit<ScheduleRecord, 'active' | 'paused' | 'currentJobId' | 'nextRunAt' | 'startedJobId'>,
    startAt?: number,
    now: number = Date.now(),
  ): Promise<ScheduleRecord> {
    const { id, cron, every, timezone, limit, endDate } = input
    if (!cron && !(typeof every === 'number' && Number.isFinite(every) && every > 0)) {
      throw new Error('Cron schedule requires either a valid cronExpression or a positive every interval (ms)')
    }
    if (limit !== undefined && limit <= 0) {
      throw new Error('Cron job limit must be greater than 0')
    }
    if (timezone) assertTimezone(timezone)
    assertRecurringOptions(input.jobOptions)

    const existing = await this.load(id)
    const pending = existing && await this.queue.getJob(existing.currentJobId)
    const sameTiming = existing?.cron === cron && existing.every === every && (existing.timezone || '') === (timezone || '')
    const keepsRun = existing?.active && !existing.paused && sameTiming
      && pending && !pending.finishedOn && existing.nextRunAt >= (startAt ?? 0)

    const nextRunAt = keepsRun ? existing.nextRunAt : this.firstRunAt(input, startAt, now)
    if (nextRunAt === null) {
      throw new Error(`Could not compute next execution time for cron expression: ${cron}`)
    }
    if (endDate !== undefined && nextRunAt > endDate) {
      throw new Error(`Next execution time (${new Date(nextRunAt).toISOString()}) exceeds endDate`)
    }

    const record: ScheduleRecord = {
      ...input,
      active: true,
      paused: false,
      count: keepsRun ? existing.count : input.count,
      startedJobId: keepsRun ? existing.startedJobId : undefined,
      currentJobId: keepsRun ? existing.currentJobId : this.runJobId(id, nextRunAt),
      nextRunAt,
    }

    // Drop the planned run so it is created again with the new data; a running one finishes undisturbed
    if (existing) {
      await this.queue.removeJob(existing.currentJobId, { unlessActive: true })
    }
    const leftover = await this.queue.getJob(record.currentJobId)
    if (leftover?.finishedOn) {
      await this.queue.removeJob(record.currentJobId)
    }

    await this.save(record)
    try {
      await this.enqueueRun(record)
    }
    catch (err) {
      if (!existing) await this.unschedule(id)
      throw err
    }
    this.logger.info(`Scheduled cron job ${id} ("${cron || `every ${every}ms`}"), next run at ${new Date(nextRunAt).toISOString()}`)
    return record
  }

  /**
   * Internal callback invoked right before a run's handler starts. Overlapping schedules plan
   * their next run here, so it does not depend on how, or whether, this one ends.
   */
  async onRunStarted(job: Job<any>): Promise<void> {
    const scheduleId = job.opts.repeat?.key
    if (!scheduleId) return
    const record = await this.load(scheduleId)
    if (!record || record.currentJobId !== job.id) return

    if (record.allowOverlap) {
      await this.advance(record)
    }
    else {
      await this.queue.redisClient.send('HSET', [this.getScheduleKey(scheduleId), 'startedJobId', job.id])
    }
  }

  /**
   * Called by Queue after a recurring job finishes to plan its next run, unless that already
   * happened when it started. Returns the job id of the run it planned.
   */
  async scheduleNextOccurrence(job: Job<any>, failed = false): Promise<string | null> {
    const repeat = job.opts.repeat
    if (!repeat) return null
    if (!repeat.key) return this.adoptUnregisteredRepeat(job)

    const record = await this.load(repeat.key)
    if (!record?.active) return null
    if (failed && record.stopOnFailure) {
      await this.unschedule(record.id)
      return null
    }
    return record.currentJobId === job.id ? this.advance(record) : null
  }

  /**
   * Keep every schedule going: plan the run after one that ended without doing so, and
   * enqueue again a planned run that went missing. Safe to run in several processes at once.
   */
  async reconcile(): Promise<void> {
    const ids = await this.queue.redisClient.send('SMEMBERS', [this.getSchedulesSetKey()]) as string[]
    for (const id of ids ?? []) {
      const record = await this.load(id)
      if (!record?.active || record.paused) continue

      const run = await this.queue.getJob(record.currentJobId)
      if (run ? run.finishedOn : record.startedJobId === record.currentJobId) {
        await this.advance(record)
      }
      else if (!run) {
        await this.enqueueRun(record)
      }
    }
  }

  /** Plan the run after the current one, or end the schedule if there is none. */
  private async advance(record: ScheduleRecord): Promise<string | null> {
    const nextRunAt = this.runAfter(record, record.nextRunAt)
    const isOver = nextRunAt === null
      || (record.limit !== undefined && record.count + 1 >= record.limit)
      || (record.endDate !== undefined && nextRunAt > record.endDate)
    const nextJobId = isOver ? '' : this.runJobId(record.id, nextRunAt)

    const advanced = await scriptLoader.execCommand(
      this.queue.redisClient,
      'advanceSchedule',
      [this.getScheduleKey(record.id), this.getSchedulesSetKey()],
      [record.id, record.currentJobId, nextJobId, String(nextRunAt ?? 0)],
    )
    if (Number(advanced) !== 1 || isOver) return null

    await this.enqueueRun({ ...record, count: record.count + 1, currentJobId: nextJobId, nextRunAt })
    return nextJobId
  }

  /** Enqueue a schedule's current run. Does nothing when that run is already enqueued. */
  private async enqueueRun(record: ScheduleRecord): Promise<void> {
    const { ttl, ...jobOptions } = record.jobOptions
    await this.queue.add(record.data, {
      ...jobOptions,
      deduplication: undefined,
      jobId: record.currentJobId,
      delay: Math.max(0, record.nextRunAt - Date.now()),
      // A run's TTL counts from when it is due, not from when it was planned
      ttl: undefined,
      expiresAt: ttl === undefined ? undefined : Math.max(record.nextRunAt, Date.now()) + ttl,
      repeat: {
        cron: record.cron || undefined,
        every: record.every,
        tz: record.timezone,
        limit: record.limit,
        endDate: record.endDate,
        count: record.count + 1,
        key: record.id,
      },
    })

    // Unscheduled or paused while this run was being added
    const [active, paused] = await this.queue.redisClient.send('HMGET', [this.getScheduleKey(record.id), 'active', 'paused']) as Array<string | null>
    if (active !== '1' || paused === '1') {
      await this.queue.removeJob(record.currentJobId, { unlessActive: true })
      return
    }
    this.queue.events?.emitCronScheduled(record.id, record.nextRunAt)
  }

  /** Register the schedule of a repeatable job that bun-queue 0.1.12 or older enqueued. */
  private async adoptUnregisteredRepeat(job: Job<any>): Promise<string | null> {
    const { repeat, jobId: _jobId, delay: _delay, dependsOn: _dependsOn, deduplication: _dedup, expiresAt: _expiresAt, ...jobOptions } = job.opts
    const { cron, every, tz, endDate, limit, count = 1 } = repeat!
    if (limit !== undefined && count >= limit) return null

    const id = this.extractScheduleId(job.id)
    const input = {
      id,
      cron: cron || '',
      every,
      timezone: tz,
      count,
      limit,
      endDate: endDate === undefined ? undefined : new Date(endDate).getTime(),
      data: job.data,
      jobOptions,
      stopOnFailure: false,
      allowOverlap: true,
    }
    const nextRunAt = this.firstRunAt(input)
    if (nextRunAt === null || (input.endDate !== undefined && nextRunAt > input.endDate)) return null
    return (await this.register(input)).currentJobId
  }

  private firstRunAt(timing: Pick<ScheduleRecord, 'cron' | 'every' | 'timezone'>, startAt?: number, now: number = Date.now()): number | null {
    if (!timing.cron) {
      return startAt !== undefined && startAt >= now ? startAt : now + timing.every!
    }
    const from = Math.max(now, startAt ?? 0)
    // A start date that itself matches the expression is a valid first run
    return this.nextCronRun(timing, from > now ? from - 1 : now, from)
  }

  private runAfter(timing: Pick<ScheduleRecord, 'cron' | 'every' | 'timezone'>, runAt: number): number | null {
    const now = Date.now()
    if (timing.cron) {
      return this.nextCronRun(timing, Math.max(now, runAt))
    }
    // Keep the cadence, skipping the intervals that have already passed
    const missed = Math.max(0, Math.floor((now - runAt) / timing.every!))
    return runAt + (missed + 1) * timing.every!
  }

  private nextCronRun(timing: Pick<ScheduleRecord, 'cron' | 'timezone'>, after: number, earliest?: number): number | null {
    const next = this.getNextExecutionTime(this.parseCronExpression(timing.cron), new Date(after), timing.timezone, earliest)
    return next ? next.getTime() : null
  }

  /** Runs are named after their time, so planning the same run twice yields one job. */
  private runJobId(scheduleId: string, runAt: number): string {
    return `${scheduleId}:run:${runAt}`
  }

  private async load(id: string): Promise<ScheduleRecord | null> {
    const meta = normalizeHash(await this.queue.redisClient.send('HGETALL', [this.getScheduleKey(id)]))
    if (!meta) return null
    const int = (raw?: string): number | undefined => (raw ? Number.parseInt(raw, 10) : undefined)
    return {
      id,
      cron: meta.cronExpression || '',
      every: int(meta.every),
      timezone: meta.timezone || undefined,
      active: meta.active === '1',
      paused: meta.paused === '1',
      count: int(meta.count) || 0,
      limit: int(meta.limit),
      endDate: int(meta.endDate),
      currentJobId: meta.lastJobId || id,
      nextRunAt: int(meta.nextRunAt) || 0,
      startedJobId: meta.startedJobId || undefined,
      data: parseJson(meta.data, {}),
      jobOptions: parseJson<JobOptions>(meta.jobOptions, {}),
      stopOnFailure: meta.stopOnFailure === '1',
      allowOverlap: meta.allowOverlap !== '0',
    }
  }

  private async save(record: ScheduleRecord): Promise<void> {
    await this.queue.redisClient.send('HSET', [
      this.getScheduleKey(record.id),
      'id',
      record.id,
      'cronExpression',
      record.cron,
      'every',
      String(record.every ?? ''),
      'timezone',
      record.timezone ?? '',
      'active',
      record.active ? '1' : '0',
      'paused',
      record.paused ? '1' : '0',
      'count',
      String(record.count),
      'limit',
      String(record.limit ?? ''),
      'endDate',
      String(record.endDate ?? ''),
      'nextRunAt',
      String(record.nextRunAt),
      'lastJobId',
      record.currentJobId,
      'startedJobId',
      record.startedJobId ?? '',
      'data',
      JSON.stringify(record.data ?? null),
      'jobOptions',
      JSON.stringify(record.jobOptions),
      'stopOnFailure',
      record.stopOnFailure ? '1' : '0',
      'allowOverlap',
      record.allowOverlap ? '1' : '0',
    ])
    await this.queue.redisClient.send('SADD', [this.getSchedulesSetKey(), record.id])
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
    const record = await this.load(this.extractScheduleId(scheduleId))
    if (!record) return null

    return {
      id: record.id,
      cronExpression: record.cron,
      every: record.every,
      timezone: record.timezone,
      active: record.active,
      paused: record.paused,
      count: record.count,
      limit: record.limit,
      endDate: record.endDate,
      lastJobId: record.currentJobId,
      nextRunAt: record.nextRunAt,
      allowOverlap: record.allowOverlap,
    }
  }

  /**
   * Pause a recurring schedule: drops its planned run and plans no more until resumed.
   * A run that is already executing finishes normally.
   */
  async pauseSchedule(scheduleId: string): Promise<boolean> {
    const record = await this.load(this.extractScheduleId(scheduleId))
    if (!record) return false
    await this.queue.redisClient.send('HSET', [this.getScheduleKey(record.id), 'paused', '1'])
    await this.queue.removeJob(record.currentJobId, { unlessActive: true })
    return true
  }

  /**
   * Resume a paused schedule and enqueue its next run. No-ops and returns false if not
   * currently paused, or if its limit or end date leaves no runs.
   */
  async resumeSchedule(scheduleId: string): Promise<boolean> {
    const record = await this.load(this.extractScheduleId(scheduleId))
    if (!record?.active || !record.paused) return false

    const nextRunAt = this.firstRunAt(record)
    if (nextRunAt === null || (record.endDate !== undefined && nextRunAt > record.endDate)) return false
    if (record.limit !== undefined && record.count >= record.limit) return false

    const resumed = { ...record, paused: false, nextRunAt, currentJobId: this.runJobId(record.id, nextRunAt), startedJobId: undefined }
    await this.save(resumed)
    await this.enqueueRun(resumed)
    return true
  }

  /**
   * Immediately trigger a one-off run of a scheduled cron job without disrupting its schedule.
   */
  async triggerNow(scheduleId: string): Promise<string | null> {
    const record = await this.load(this.extractScheduleId(scheduleId))
    if (!record) return null
    const job = await this.queue.add(record.data, record.jobOptions)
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
   * Unschedule a cron job by its schedule ID or the job ID of one of its runs, removing the
   * schedule and its planned run. A run that is already executing finishes normally.
   */
  async unschedule(jobId: string): Promise<boolean> {
    try {
      const scheduleId = this.extractScheduleId(jobId)
      const record = await this.load(scheduleId)
      const existed = Boolean(record || await this.queue.redisClient.exists(this.queue.getJobKey(jobId)))

      await this.queue.redisClient.send('DEL', [this.getScheduleKey(scheduleId)])
      await this.queue.redisClient.send('SREM', [this.getSchedulesSetKey(), scheduleId])
      for (const id of new Set([jobId, record?.currentJobId ?? jobId])) {
        await this.queue.removeJob(id, { unlessActive: true })
      }

      this.logger.info(`Unscheduled cron job ${jobId}`)
      return existed
    }
    catch (error) {
      this.logger.error(`Error unscheduling cron job ${jobId}: ${toError(error).message}`)
      return false
    }
  }

  /** Schedules live in the queue's storage, so there is nothing to stop in this process. */
  stopAll(): void {}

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
