#!/usr/bin/env bun
/* eslint-disable no-console */
import type { JobOptions, JobStatus, LogFormat, LogLevel, QueueConfig, QueueDriverName, QueueSchedulingStrategy } from '../src'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { CLI } from '@stacksjs/clapp'
import { version } from '../package.json'
import {
  FailedJobManager,
  getConfig,
  getRegisteredJob,
  JobBase,
  Queue,
  QueueManager,
  QueueWorker,
  registerJob,
  setQueueManager,
} from '../src'

const VALID_DRIVERS = new Set<QueueDriverName>(['redis', 'dragonfly', 'valkey', 'memory', 'database'])
const VALID_STATUSES = new Set<JobStatus>(['waiting', 'active', 'completed', 'failed', 'delayed', 'paused', 'blocked'])
const VALID_STRATEGIES = new Set<QueueSchedulingStrategy>(['weighted', 'round-robin', 'priority'])
const VALID_LOG_FORMATS = new Set<LogFormat>(['text', 'json'])

interface CommonCliOptions {
  driver?: string
  connection?: string
  prefix?: string
  url?: string
  db?: string
  logLevel?: string
  logFormat?: string
}

function parseDriver(raw: string | undefined, fallback: QueueDriverName = 'redis'): QueueDriverName {
  if (!raw) return fallback
  const normalized = raw.toLowerCase() as QueueDriverName
  if (!VALID_DRIVERS.has(normalized)) {
    throw new Error(`Invalid driver "${raw}". Expected one of: ${Array.from(VALID_DRIVERS).join(', ')}`)
  }
  return normalized
}

/**
 * Parse a numeric CLI flag without treating `0` as falsy/missing.
 */
function parseFiniteNumber(raw: unknown, fallback: number, min?: number): number {
  if (raw === undefined || raw === null || raw === '') {
    return fallback
  }
  const n = Number(raw)
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid numeric option value "${String(raw)}"`)
  }
  if (min !== undefined && n < min) {
    throw new Error(`Numeric option value ${n} must be >= ${min}`)
  }
  return n
}

/**
 * Resolve CLI flags over the project's queue config. Only a command that runs jobs should also
 * recover stalled ones; the others would hold their process open for it.
 */
async function buildQueueConfig(options: CommonCliOptions, runsJobs = false): Promise<QueueConfig> {
  const cfg = await getConfig()
  const driver = parseDriver(options.driver ?? options.connection, cfg.driver || 'redis')
  const logFormat = options.logFormat && VALID_LOG_FORMATS.has(options.logFormat as LogFormat)
    ? (options.logFormat as LogFormat)
    : cfg.logFormat
  const merged: QueueConfig = {
    ...cfg,
    driver,
    prefix: options.prefix ?? cfg.prefix ?? 'queue',
    logLevel: (options.logLevel as LogLevel | undefined) ?? 'silent',
    logFormat,
    stalledJobCheckInterval: runsJobs ? cfg.stalledJobCheckInterval : 0,
  }
  if (options.url) {
    if (driver === 'dragonfly') merged.dragonfly = { ...merged.dragonfly, url: options.url }
    else if (driver === 'valkey') merged.valkey = { ...merged.valkey, url: options.url }
    else merged.redis = { ...merged.redis, url: options.url }
  }
  if (options.db) {
    merged.database = { ...merged.database, path: options.db }
  }
  return merged
}

/**
 * Import user job modules and automatically register any exported `JobBase` subclasses.
 */
async function loadJobModules(spec?: string): Promise<void> {
  if (!spec) return
  const files = spec.split(',').map(s => s.trim()).filter(Boolean)
  for (const file of files) {
    const abs = resolve(process.cwd(), file)
    const mod = await import(pathToFileURL(abs).href) as Record<string, unknown>
    for (const [exportKey, exported] of Object.entries(mod)) {
      if (typeof exported === 'function' && exported.prototype instanceof JobBase) {
        const name = exported.name || (exportKey !== 'default' ? exportKey : '')
        if (name && !getRegisteredJob(name)) {
          registerJob(exported as new (..._args: any[]) => JobBase, name)
        }
      }
    }
  }
}

function outputResult(asJson: boolean, payload: Record<string, unknown>, text: string): void {
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2))
  }
  else {
    console.log(text)
  }
}

const cli = new CLI('bun-queue')

cli
  .command('work [queues]', 'Start processing jobs from one or more queues (comma-separated, optional :weight)')
  .option('--connection <name>', 'Queue connection/driver (redis, dragonfly, valkey, memory, database)')
  .option('--driver <driver>', 'Alias for --connection')
  .option('--url <url>', 'Redis/Valkey/Dragonfly connection URL')
  .option('--db <path>', 'SQLite database path (when using database driver)')
  .option('--prefix <prefix>', 'Redis key prefix')
  .option('--jobs <files>', 'Comma-separated TS/JS files to import so JobBase classes and handlers register')
  .option('--require <files>', 'Alias for --jobs')
  .option('--concurrency <count>', 'Concurrent jobs per worker', { default: 1 })
  .option('--timeout <ms>', 'Job timeout in milliseconds (0 = no timeout)', { default: 60000 })
  .option('--sleep <ms>', 'Sleep interval in ms when idle', { default: 50 })
  .option('--tries <count>', 'Attempts for jobs that set none (default: 3)')
  .option('--retry-delay <ms>', 'Time between attempts for jobs without a backoff (default: 1000, doubling)')
  .option('--memory <mb>', 'Memory limit in MB (0 = unlimited)', { default: 256 })
  .option('--max-jobs <count>', 'Stop after processing N jobs (0 = unlimited)', { default: 0 })
  .option('--max-time <seconds>', 'Stop after running N seconds (0 = unlimited)', { default: 0 })
  .option('--strategy <mode>', 'Multi-queue selection strategy (weighted, round-robin, priority)', { default: 'weighted' })
  .option('--shutdown-timeout <ms>', 'Graceful shutdown wait timeout in ms', { default: 30000 })
  .option('--once', 'Stop when the queue is empty', { default: false })
  .option('--log-level <level>', 'Log level (debug, info, warn, error, silent)', { default: 'info' })
  .option('--log-format <format>', 'Log format (text, json)', { default: 'text' })
  .action(async (queues: string | undefined, options: Record<string, any>) => {
    await loadJobModules(options.jobs || options.require)

    const strategy = String(options.strategy || 'weighted') as QueueSchedulingStrategy
    if (!VALID_STRATEGIES.has(strategy)) {
      console.error(`Invalid strategy "${strategy}". Expected one of: ${Array.from(VALID_STRATEGIES).join(', ')}`)
      process.exit(1)
    }

    const queueCfg = await buildQueueConfig({
      driver: options.driver,
      connection: options.connection,
      prefix: options.prefix,
      url: options.url,
      db: options.db,
      logLevel: options.logLevel || 'info',
      logFormat: options.logFormat || 'text',
    }, true)
    const connectionName = options.connection || options.driver || queueCfg.driver || 'redis'
    const shutdownTimeout = parseFiniteNumber(options.shutdownTimeout, 30000, 0)

    const manager = new QueueManager({
      default: connectionName,
      connections: {
        [connectionName]: {
          ...queueCfg,
          driver: queueCfg.driver || 'redis',
        },
      },
    })

    // Jobs that dispatch other jobs do so on the same connection
    setQueueManager(manager)

    const worker = new QueueWorker(manager, {
      connection: connectionName,
      queue: queues || 'default',
      concurrency: parseFiniteNumber(options.concurrency, 1, 1),
      timeout: parseFiniteNumber(options.timeout, 60000, 0),
      sleep: parseFiniteNumber(options.sleep, 50, 0),
      delay: options.retryDelay === undefined ? undefined : parseFiniteNumber(options.retryDelay, 0, 0),
      maxTries: options.tries === undefined ? undefined : parseFiniteNumber(options.tries, 1, 1),
      memory: parseFiniteNumber(options.memory, 256, 0),
      maxJobs: parseFiniteNumber(options.maxJobs, 0, 0),
      maxTime: parseFiniteNumber(options.maxTime, 0, 0),
      queueStrategy: strategy,
      stopWhenEmpty: Boolean(options.once),
      logLevel: (options.logLevel as LogLevel | undefined) || 'info',
    })

    let shuttingDown = false
    const shutdown = async () => {
      if (shuttingDown) return
      shuttingDown = true
      console.log('Shutting down worker...')
      await worker.stop(0, { wait: true, close: true, timeout: shutdownTimeout })
      await manager.close()
      process.exit(worker.getExitCode() || 0)
    }

    const onSignal = () => {
      void shutdown()
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)

    try {
      await worker.work()
      const exitCode = worker.getExitCode()
      if (exitCode !== 0) {
        process.exitCode = exitCode
      }
    }
    finally {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      await worker.close()
      await manager.close()
    }
  })

cli
  .command('enqueue <queue> [data]', 'Enqueue a JSON job payload onto a queue')
  .option('--data <json>', 'JSON payload string (alternative to positional [data])')
  .option('--delay <ms>', 'Delay before processing in ms')
  .option('--priority <n>', 'Job priority (higher number = higher priority)')
  .option('--attempts <count>', 'Max attempts for this job')
  .option('--job-id <id>', 'Explicit deduplicated job ID')
  .option('--json', 'Output JSON', { default: false })
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, positionalData: string | undefined, options: Record<string, any>) => {
    const rawData = options.data ?? positionalData ?? '{}'
    let parsedData: unknown
    try {
      parsedData = JSON.parse(String(rawData))
    }
    catch {
      console.error(`Invalid JSON payload: ${String(rawData)}`)
      process.exit(1)
    }

    const jobOpts: JobOptions = {}
    if (options.delay !== undefined) jobOpts.delay = parseFiniteNumber(options.delay, 0, 0)
    if (options.priority !== undefined) jobOpts.priority = parseFiniteNumber(options.priority, 0)
    if (options.attempts !== undefined) jobOpts.attempts = parseFiniteNumber(options.attempts, 1, 1)
    if (options.jobId !== undefined) jobOpts.jobId = String(options.jobId)

    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      const job = await queue.add(parsedData, jobOpts)
      outputResult(
        Boolean(options.json),
        { id: job.id, queue: queueName, delay: job.delay, timestamp: job.timestamp },
        `Enqueued job ${job.id} onto "${queueName}"`,
      )
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('ping [queue]', 'Check connectivity to the configured queue backend')
  .option('--driver <driver>', 'Queue driver (redis, dragonfly, valkey, memory, database)')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string | undefined, options: Record<string, any>) => {
    const queue = new Queue(queueName || 'default', await buildQueueConfig(options))
    try {
      const ok = await queue.ping()
      console.log(JSON.stringify({ ok, queue: queue.name }))
      if (!ok) process.exit(1)
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('status <queue>', 'Show job counts and pause status for a queue')
  .option('--driver <driver>', 'Queue driver (redis, dragonfly, valkey, memory, database)')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      const [counts, paused, dlqCount] = await Promise.all([
        queue.getJobCounts(),
        queue.isPaused(),
        queue.getDeadLetterQueue().count(),
      ])
      console.log(JSON.stringify({ queue: queueName, paused, counts, deadLetter: dlqCount }, null, 2))
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('pause <queue>', 'Pause job processing on a queue')
  .option('--json', 'Output JSON', { default: false })
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      await queue.pause()
      outputResult(Boolean(options.json), { queue: queueName, paused: true }, `Paused queue "${queueName}"`)
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('resume <queue>', 'Resume job processing on a queue')
  .option('--json', 'Output JSON', { default: false })
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      await queue.resume()
      outputResult(Boolean(options.json), { queue: queueName, paused: false }, `Resumed queue "${queueName}"`)
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('drain <queue>', 'Remove pending waiting/prioritized (and optionally --delayed) jobs without touching active/completed/failed')
  .option('--delayed', 'Also drain delayed jobs', { default: false })
  .option('--json', 'Output JSON', { default: false })
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      await queue.drain(Boolean(options.delayed))
      outputResult(
        Boolean(options.json),
        { queue: queueName, drained: true, includeDelayed: Boolean(options.delayed) },
        `Drained queue "${queueName}"`,
      )
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('empty <queue>', 'Remove all jobs from a queue')
  .option('--json', 'Output JSON', { default: false })
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      await queue.empty()
      outputResult(Boolean(options.json), { queue: queueName, emptied: true }, `Emptied queue "${queueName}"`)
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('remove <queue> <jobId>', 'Remove a specific job from a queue')
  .option('--json', 'Output JSON', { default: false })
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, jobId: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      const existing = await queue.getJob(jobId)
      if (!existing) {
        outputResult(Boolean(options.json), { queue: queueName, jobId, removed: false }, `Job "${jobId}" not found in "${queueName}"`)
        process.exit(1)
      }
      await queue.removeJob(jobId)
      outputResult(Boolean(options.json), { queue: queueName, jobId, removed: true }, `Removed job "${jobId}" from "${queueName}"`)
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('jobs <queue>', 'List jobs in a queue by status')
  .option('--status <status>', 'Job status (waiting, active, completed, failed, delayed, paused, blocked)', { default: 'waiting' })
  .option('--limit <count>', 'Maximum jobs to display', { default: 25 })
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, options: Record<string, any>) => {
    const status = String(options.status || 'waiting') as JobStatus
    if (!VALID_STATUSES.has(status)) {
      console.error(`Invalid status "${status}". Expected one of: ${Array.from(VALID_STATUSES).join(', ')}`)
      process.exit(1)
    }
    const limit = parseFiniteNumber(options.limit, 25, 1)
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      const jobs = await queue.getJobs(status, 0, limit - 1)
      console.log(JSON.stringify(jobs.map(j => ({
        id: j.id,
        name: j.name,
        attemptsMade: j.attemptsMade,
        timestamp: j.timestamp,
        failedReason: j.failedReason,
      })), null, 2))
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('inspect <queue> <jobId>', 'Inspect a single job payload, options, state, and logs')
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, jobId: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      const job = await queue.getJob(jobId)
      if (!job) {
        console.error(`Job "${jobId}" not found in queue "${queueName}"`)
        process.exit(1)
      }
      const [state, logs] = await Promise.all([job.getState(), job.getLogs()])
      console.log(JSON.stringify({
        id: job.id,
        name: job.name,
        state,
        data: job.data,
        opts: job.opts,
        progress: job.progress,
        attemptsMade: job.attemptsMade,
        failedReason: job.failedReason,
        returnvalue: job.returnvalue,
        logs,
      }, null, 2))
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('dlq <action> <queue>', 'Manage dead letter queue (actions: list, count, republish, prune, clear)')
  .option('--id <jobId>', 'Job ID for single republish (omit to republish all)')
  .option('--max-age <ms>', 'Max age in ms for dlq prune (in addition to expired ghost pruning)')
  .option('--json', 'Output JSON', { default: false })
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (action: string, queueName: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      const dlq = queue.getDeadLetterQueue()
      if (action === 'count') {
        console.log(JSON.stringify({ queue: dlq.name, count: await dlq.count() }))
      }
      else if (action === 'list') {
        const jobs = await dlq.getJobs(0, 99)
        console.log(JSON.stringify(jobs.map(j => ({
          id: j.id,
          failedReason: j.failedReason,
          attemptsMade: j.attemptsMade,
          data: j.data,
        })), null, 2))
      }
      else if (action === 'republish') {
        if (options.id) {
          const job = await dlq.republishJob(String(options.id))
          outputResult(
            Boolean(options.json),
            { queue: dlq.name, id: String(options.id), republished: Boolean(job) },
            job ? `Republished DLQ job ${job.id}` : `DLQ job ${options.id} not found`,
          )
        }
        else {
          const res = await dlq.republishAll()
          outputResult(
            Boolean(options.json),
            { queue: dlq.name, ...res },
            `Republished ${res.republished} DLQ job(s) (${res.failed} failed)`,
          )
        }
      }
      else if (action === 'prune') {
        const expired = await dlq.pruneExpired()
        const aged = options.maxAge !== undefined
          ? await dlq.pruneOlderThan(parseFiniteNumber(options.maxAge, 0, 0))
          : 0
        outputResult(
          Boolean(options.json),
          { queue: dlq.name, expired, aged, total: expired + aged },
          `Pruned ${expired + aged} DLQ job(s) (${expired} expired, ${aged} aged)`,
        )
      }
      else if (action === 'clear') {
        await dlq.clear()
        outputResult(Boolean(options.json), { queue: dlq.name, cleared: true }, `Cleared DLQ "${dlq.name}"`)
      }
      else {
        console.error(`Unknown dlq action "${action}". Expected: list, count, republish, prune, clear`)
        process.exit(1)
      }
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('cron <action> <queue>', 'Manage cron schedules (actions: list, pause, resume, trigger, unschedule)')
  .option('--id <scheduleId>', 'Schedule ID for pause/resume/trigger/unschedule')
  .option('--json', 'Output JSON', { default: false })
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (action: string, queueName: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      const scheduler = queue.getCronScheduler()!
      if (action === 'list') {
        console.log(JSON.stringify(await scheduler.listSchedules(), null, 2))
      }
      else if (action === 'pause' && options.id) {
        const ok = await scheduler.pauseSchedule(String(options.id))
        outputResult(Boolean(options.json), { id: String(options.id), paused: ok }, ok ? `Paused ${options.id}` : `Not found: ${options.id}`)
      }
      else if (action === 'resume' && options.id) {
        const ok = await scheduler.resumeSchedule(String(options.id))
        outputResult(Boolean(options.json), { id: String(options.id), resumed: ok }, ok ? `Resumed ${options.id}` : `Not found: ${options.id}`)
      }
      else if (action === 'trigger' && options.id) {
        const jobId = await scheduler.triggerNow(String(options.id))
        outputResult(
          Boolean(options.json),
          { id: String(options.id), triggered: Boolean(jobId), jobId: jobId ?? null },
          jobId ? `Triggered schedule ${options.id} -> job ${jobId}` : `Not found: ${options.id}`,
        )
        if (!jobId) process.exit(1)
      }
      else if (action === 'unschedule' && options.id) {
        const ok = await scheduler.unschedule(String(options.id))
        outputResult(Boolean(options.json), { id: String(options.id), unscheduled: ok }, ok ? `Unscheduled ${options.id}` : `Not found: ${options.id}`)
      }
      else {
        console.error(`Invalid cron command. Use: list | pause --id <id> | resume --id <id> | trigger --id <id> | unschedule --id <id>`)
        process.exit(1)
      }
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('metrics <queue>', 'Show metrics snapshot (or Prometheus format with --prometheus)')
  .option('--prometheus', 'Output in Prometheus text exposition format', { default: false })
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, options: Record<string, any>) => {
    const baseCfg = await buildQueueConfig(options)
    const queue = new Queue(queueName, { ...baseCfg, metrics: { enabled: true, collectInterval: 60000 } })
    try {
      if (options.prometheus) {
        console.log(await queue.getMetricsCollector()!.toPrometheus())
      }
      else {
        console.log(JSON.stringify(await queue.getMetrics(), null, 2))
      }
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('failed', 'List failed jobs from FailedJobManager')
  .option('--driver <driver>', 'Failed job driver (redis, dragonfly, valkey, memory, database)')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--table <name>', 'SQLite failed jobs table name', { default: 'failed_jobs' })
  .option('--failed-prefix <prefix>', 'Failed job key prefix', { default: 'failed_jobs' })
  .option('--prefix <prefix>', 'Queue key prefix (default: queue)')
  .option('--limit <count>', 'Maximum failed jobs to list')
  .option('--offset <count>', 'Pagination offset', { default: 0 })
  .action(async (options: Record<string, any>) => {
    const queueCfg = await buildQueueConfig(options)
    const manager = new FailedJobManager(queueCfg.driver || 'redis', {
      prefix: options.failedPrefix || 'failed_jobs',
      table: options.table || 'failed_jobs',
      queueConfig: queueCfg,
    })
    try {
      const limit = options.limit !== undefined ? parseFiniteNumber(options.limit, 100, 0) : undefined
      const offset = parseFiniteNumber(options.offset, 0, 0)
      const jobs = await manager.all({ limit, offset })
      console.log(JSON.stringify(jobs, null, 2))
    }
    finally {
      manager.close()
    }
  })

cli
  .command('retry <id>', 'Retry a failed job by ID (or "all")')
  .option('--driver <driver>', 'Failed job driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--table <name>', 'SQLite failed jobs table name', { default: 'failed_jobs' })
  .option('--failed-prefix <prefix>', 'Failed job key prefix', { default: 'failed_jobs' })
  .option('--prefix <prefix>', 'Target queue key prefix (default: queue)')
  .option('--json', 'Output JSON', { default: false })
  .action(async (id: string, options: Record<string, any>) => {
    // Queue config uses --prefix (default 'queue'), completely separate from --failed-prefix ('failed_jobs')
    const queueCfg = await buildQueueConfig(options)
    const driver = queueCfg.driver || 'redis'
    const queueManager = new QueueManager({
      default: driver,
      connections: {
        [driver]: { ...queueCfg, driver },
      },
    })
    const failedManager = new FailedJobManager(driver, {
      prefix: options.failedPrefix || 'failed_jobs',
      table: options.table || 'failed_jobs',
      queueConfig: queueCfg,
      queueManager,
    })
    try {
      if (id === 'all') {
        const result = await failedManager.retryAll(queueManager)
        outputResult(
          Boolean(options.json),
          result,
          `Retried ${result.retried} job(s) (${result.failed} failed)`,
        )
      }
      else {
        const ok = await failedManager.retry(id, queueManager)
        outputResult(
          Boolean(options.json),
          { id, retried: ok },
          ok ? `Retried failed job ${id}` : `Failed job ${id} not found or could not be retried`,
        )
        if (!ok) process.exit(1)
      }
    }
    finally {
      failedManager.close()
      await queueManager.close()
    }
  })

cli
  .command('forget <id>', 'Delete a single failed job record by ID')
  .option('--driver <driver>', 'Failed job driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--table <name>', 'SQLite failed jobs table name', { default: 'failed_jobs' })
  .option('--failed-prefix <prefix>', 'Failed job key prefix', { default: 'failed_jobs' })
  .option('--prefix <prefix>', 'Queue key prefix (default: queue)')
  .option('--json', 'Output JSON', { default: false })
  .action(async (id: string, options: Record<string, any>) => {
    const queueCfg = await buildQueueConfig(options)
    const manager = new FailedJobManager(queueCfg.driver || 'redis', {
      prefix: options.failedPrefix || 'failed_jobs',
      table: options.table || 'failed_jobs',
      queueConfig: queueCfg,
    })
    try {
      const ok = await manager.forget(id)
      outputResult(
        Boolean(options.json),
        { id, deleted: ok },
        ok ? `Deleted failed job ${id}` : `Failed job ${id} not found`,
      )
    }
    finally {
      manager.close()
    }
  })

cli
  .command('flush', 'Delete all failed jobs (optionally older than --hours)')
  .option('--driver <driver>', 'Failed job driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--table <name>', 'SQLite failed jobs table name', { default: 'failed_jobs' })
  .option('--failed-prefix <prefix>', 'Failed job key prefix', { default: 'failed_jobs' })
  .option('--prefix <prefix>', 'Queue key prefix (default: queue)')
  .option('--hours <hours>', 'Only flush jobs older than N hours')
  .option('--json', 'Output JSON', { default: false })
  .action(async (options: Record<string, any>) => {
    let hours: number | undefined
    if (options.hours !== undefined) {
      hours = parseFiniteNumber(options.hours, 0, 0)
    }
    const queueCfg = await buildQueueConfig(options)
    const manager = new FailedJobManager(queueCfg.driver || 'redis', {
      prefix: options.failedPrefix || 'failed_jobs',
      table: options.table || 'failed_jobs',
      queueConfig: queueCfg,
    })
    try {
      await manager.flush(hours)
      outputResult(
        Boolean(options.json),
        { flushed: true, hours: hours ?? null },
        hours !== undefined ? `Flushed failed jobs older than ${hours}h` : 'Flushed all failed jobs',
      )
    }
    finally {
      manager.close()
    }
  })

cli.command('version', 'Show the version of the CLI').action(() => {
  console.log(version)
})

cli.version(version)
cli.help()
cli.parse()
