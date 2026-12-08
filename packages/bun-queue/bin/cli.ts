#!/usr/bin/env bun
/* eslint-disable no-console */
import type { JobStatus, LogLevel, QueueConfig, QueueDriverName } from '../src'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { CLI } from '@stacksjs/clapp'
import { version } from '../package.json'
import { FailedJobManager, getConfig, Queue, QueueManager, QueueWorker } from '../src'

const VALID_DRIVERS = new Set<QueueDriverName>(['redis', 'dragonfly', 'valkey', 'memory', 'database'])
const VALID_STATUSES = new Set<JobStatus>(['waiting', 'active', 'completed', 'failed', 'delayed', 'paused'])

interface CommonCliOptions {
  driver?: string
  connection?: string
  prefix?: string
  url?: string
  db?: string
  logLevel?: string
}

function parseDriver(raw: string | undefined, fallback: QueueDriverName = 'redis'): QueueDriverName {
  if (!raw) return fallback
  const normalized = raw.toLowerCase() as QueueDriverName
  if (!VALID_DRIVERS.has(normalized)) {
    throw new Error(`Invalid driver "${raw}". Expected one of: ${Array.from(VALID_DRIVERS).join(', ')}`)
  }
  return normalized
}

async function buildQueueConfig(options: CommonCliOptions): Promise<QueueConfig> {
  const cfg = await getConfig()
  const driver = parseDriver(options.driver ?? options.connection, cfg.driver || 'redis')
  const merged: QueueConfig = {
    ...cfg,
    driver,
    prefix: options.prefix ?? cfg.prefix ?? 'queue',
    logLevel: (options.logLevel as LogLevel | undefined) ?? 'silent',
    stalledJobCheckInterval: 0,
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

async function loadJobModules(spec?: string): Promise<void> {
  if (!spec) return
  const files = spec.split(',').map(s => s.trim()).filter(Boolean)
  for (const file of files) {
    const abs = resolve(process.cwd(), file)
    await import(pathToFileURL(abs).href)
  }
}

const cli = new CLI('bun-queue')

cli
  .command('work [queues]', 'Start processing jobs from one or more queues (comma-separated, optional :weight)')
  .option('--connection <name>', 'Queue connection/driver (redis, dragonfly, valkey, memory, database)')
  .option('--url <url>', 'Redis/Valkey/Dragonfly connection URL')
  .option('--db <path>', 'SQLite database path (when using database driver)')
  .option('--prefix <prefix>', 'Redis key prefix')
  .option('--jobs <files>', 'Comma-separated TS/JS files to import so JobBase classes and handlers register')
  .option('--require <files>', 'Alias for --jobs')
  .option('--concurrency <count>', 'Concurrent jobs per worker', { default: 1 })
  .option('--timeout <ms>', 'Job timeout in milliseconds', { default: 60000 })
  .option('--sleep <ms>', 'Sleep interval in ms when idle', { default: 50 })
  .option('--tries <count>', 'Max retry attempts per job', { default: 3 })
  .option('--memory <mb>', 'Memory limit in MB', { default: 256 })
  .option('--max-jobs <count>', 'Stop after processing N jobs (0 = unlimited)', { default: 0 })
  .option('--max-time <seconds>', 'Stop after running N seconds (0 = unlimited)', { default: 0 })
  .option('--once', 'Stop when the queue is empty', { default: false })
  .option('--log-level <level>', 'Log level (debug, info, warn, error, silent)', { default: 'info' })
  .action(async (queues: string | undefined, options: Record<string, any>) => {
    await loadJobModules(options.jobs || options.require)

    const queueCfg = await buildQueueConfig({
      connection: options.connection,
      prefix: options.prefix,
      url: options.url,
      db: options.db,
      logLevel: options.logLevel || 'info',
    })
    const connectionName = options.connection || queueCfg.driver || 'redis'

    const manager = new QueueManager({
      default: connectionName,
      connections: {
        [connectionName]: {
          ...queueCfg,
          driver: queueCfg.driver || 'redis',
        },
      },
    })

    const worker = new QueueWorker(manager, {
      connection: connectionName,
      queue: queues || 'default',
      concurrency: Number(options.concurrency) || 1,
      timeout: Number(options.timeout) || 60000,
      sleep: Number(options.sleep) || 50,
      maxTries: Number(options.tries) || 3,
      memory: Number(options.memory) || 256,
      maxJobs: Number(options.maxJobs) || 0,
      maxTime: Number(options.maxTime) || 0,
      stopWhenEmpty: Boolean(options.once),
    })

    const shutdown = async () => {
      console.log('Shutting down worker...')
      await worker.stop(0, { wait: true, close: true })
      await manager.close()
      process.exit(0)
    }

    process.once('SIGINT', () => { void shutdown() })
    process.once('SIGTERM', () => { void shutdown() })

    try {
      await worker.work()
    }
    finally {
      worker.close()
      await manager.close()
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
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      await queue.pause()
      console.log(`Paused queue "${queueName}"`)
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('resume <queue>', 'Resume job processing on a queue')
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      await queue.resume()
      console.log(`Resumed queue "${queueName}"`)
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('empty <queue>', 'Remove all jobs from a queue')
  .option('--driver <driver>', 'Queue driver')
  .option('--url <url>', 'Backend connection URL')
  .option('--db <path>', 'SQLite database path')
  .option('--prefix <prefix>', 'Key prefix')
  .action(async (queueName: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, await buildQueueConfig(options))
    try {
      await queue.empty()
      console.log(`Emptied queue "${queueName}"`)
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('jobs <queue>', 'List jobs in a queue by status')
  .option('--status <status>', 'Job status (waiting, active, completed, failed, delayed, paused)', { default: 'waiting' })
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
    const limit = Math.max(1, Number(options.limit) || 25)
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
  .command('dlq <action> <queue>', 'Manage dead letter queue (actions: list, count, republish, clear)')
  .option('--id <jobId>', 'Job ID for single republish (omit to republish all)')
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
          console.log(job ? `Republished DLQ job ${job.id}` : `DLQ job ${options.id} not found`)
        }
        else {
          const res = await dlq.republishAll()
          console.log(`Republished ${res.republished} DLQ job(s) (${res.failed} failed)`)
        }
      }
      else if (action === 'clear') {
        await dlq.clear()
        console.log(`Cleared DLQ "${dlq.name}"`)
      }
      else {
        console.error(`Unknown dlq action "${action}". Expected: list, count, republish, clear`)
        process.exit(1)
      }
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('cron <action> <queue>', 'Manage cron schedules (actions: list, pause, resume, unschedule)')
  .option('--id <scheduleId>', 'Schedule ID for pause/resume/unschedule')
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
        console.log(await scheduler.pauseSchedule(String(options.id)) ? `Paused ${options.id}` : `Not found: ${options.id}`)
      }
      else if (action === 'resume' && options.id) {
        console.log(await scheduler.resumeSchedule(String(options.id)) ? `Resumed ${options.id}` : `Not found: ${options.id}`)
      }
      else if (action === 'unschedule' && options.id) {
        console.log(await scheduler.unschedule(String(options.id)) ? `Unscheduled ${options.id}` : `Not found: ${options.id}`)
      }
      else {
        console.error(`Invalid cron command. Use: list | pause --id <id> | resume --id <id> | unschedule --id <id>`)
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
  .option('--prefix <prefix>', 'Failed job key prefix', { default: 'failed_jobs' })
  .action(async (options: Record<string, any>) => {
    const queueCfg = await buildQueueConfig(options)
    const manager = new FailedJobManager(queueCfg.driver || 'redis', {
      prefix: options.prefix || 'failed_jobs',
      queueConfig: queueCfg,
    })
    try {
      const jobs = await manager.all()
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
  .option('--prefix <prefix>', 'Failed job key prefix', { default: 'failed_jobs' })
  .action(async (id: string, options: Record<string, any>) => {
    const queueCfg = await buildQueueConfig(options)
    const driver = queueCfg.driver || 'redis'
    const queueManager = new QueueManager({
      default: driver,
      connections: {
        [driver]: { ...queueCfg, driver },
      },
    })
    const failedManager = new FailedJobManager(driver, {
      prefix: options.prefix || 'failed_jobs',
      queueConfig: queueCfg,
      queueManager,
    })
    try {
      if (id === 'all') {
        const result = await failedManager.retryAll(queueManager)
        console.log(`Retried ${result.retried} job(s) (${result.failed} failed)`)
      }
      else {
        const ok = await failedManager.retry(id, queueManager)
        console.log(ok ? `Retried failed job ${id}` : `Failed job ${id} not found or could not be retried`)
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
  .option('--prefix <prefix>', 'Failed job key prefix', { default: 'failed_jobs' })
  .action(async (id: string, options: Record<string, any>) => {
    const queueCfg = await buildQueueConfig(options)
    const manager = new FailedJobManager(queueCfg.driver || 'redis', {
      prefix: options.prefix || 'failed_jobs',
      queueConfig: queueCfg,
    })
    try {
      const ok = await manager.forget(id)
      console.log(ok ? `Deleted failed job ${id}` : `Failed job ${id} not found`)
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
  .option('--prefix <prefix>', 'Failed job key prefix', { default: 'failed_jobs' })
  .option('--hours <hours>', 'Only flush jobs older than N hours')
  .action(async (options: Record<string, any>) => {
    let hours: number | undefined
    if (options.hours !== undefined) {
      hours = Number(options.hours)
      if (!Number.isFinite(hours) || hours < 0) {
        console.error(`Invalid --hours value: "${options.hours}"`)
        process.exit(1)
      }
    }
    const queueCfg = await buildQueueConfig(options)
    const manager = new FailedJobManager(queueCfg.driver || 'redis', {
      prefix: options.prefix || 'failed_jobs',
      queueConfig: queueCfg,
    })
    try {
      await manager.flush(hours)
      console.log(hours !== undefined ? `Flushed failed jobs older than ${hours}h` : 'Flushed all failed jobs')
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
