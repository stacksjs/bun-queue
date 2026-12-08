#!/usr/bin/env bun
/* eslint-disable no-console */
import process from 'node:process'
import { CLI } from '@stacksjs/clapp'
import { version } from '../package.json'
import { FailedJobManager, getConfig, Queue, QueueManager, QueueWorker } from '../src'

const cli = new CLI('bun-queue')

cli
  .command('work [queues]', 'Start processing jobs from one or more queues')
  .option('--connection <name>', 'Queue connection name (redis, dragonfly, valkey, memory, database)', { default: 'redis' })
  .option('--timeout <ms>', 'Job timeout in milliseconds', { default: 60000 })
  .option('--sleep <ms>', 'Sleep interval in ms when idle', { default: 50 })
  .option('--tries <count>', 'Max retry attempts per job', { default: 3 })
  .option('--memory <mb>', 'Memory limit in MB', { default: 256 })
  .option('--once', 'Stop when the queue is empty', { default: false })
  .action(async (queues: string | undefined, options: Record<string, any>) => {
    const cfg = await getConfig()
    const manager = new QueueManager({
      default: options.connection || 'redis',
      connections: {
        [options.connection || 'redis']: {
          driver: (options.connection || 'redis') as any,
          ...cfg,
        },
      },
    })

    const worker = new QueueWorker(manager, {
      connection: options.connection || 'redis',
      queue: queues || 'default',
      timeout: Number(options.timeout) || 60000,
      sleep: Number(options.sleep) || 50,
      maxTries: Number(options.tries) || 3,
      memory: Number(options.memory) || 256,
      stopWhenEmpty: Boolean(options.once),
    })

    const shutdown = async () => {
      console.log('Shutting down worker...')
      await worker.stop(0, { wait: true })
      await manager.close()
      process.exit(0)
    }

    process.once('SIGINT', () => { void shutdown() })
    process.once('SIGTERM', () => { void shutdown() })

    await worker.work()
    await manager.close()
  })

cli
  .command('status <queue>', 'Show job counts for a queue')
  .option('--driver <driver>', 'Queue driver (redis, dragonfly, valkey, memory, database)', { default: 'redis' })
  .option('--prefix <prefix>', 'Redis key prefix', { default: 'queue' })
  .action(async (queueName: string, options: Record<string, any>) => {
    const queue = new Queue(queueName, {
      driver: options.driver,
      prefix: options.prefix,
      logLevel: 'silent',
    })
    try {
      const counts = await queue.getJobCounts()
      const paused = await queue.isPaused()
      console.log(JSON.stringify({ queue: queueName, paused, counts }, null, 2))
    }
    finally {
      await queue.close()
    }
  })

cli
  .command('failed', 'List failed jobs')
  .option('--driver <driver>', 'Failed job driver (redis, dragonfly, valkey, memory, database)', { default: 'redis' })
  .option('--prefix <prefix>', 'Failed job key prefix', { default: 'failed_jobs' })
  .action(async (options: Record<string, any>) => {
    const manager = new FailedJobManager(options.driver, { prefix: options.prefix })
    const jobs = await manager.all()
    console.log(JSON.stringify(jobs, null, 2))
  })

cli
  .command('retry <id>', 'Retry a failed job by ID (or "all")')
  .option('--driver <driver>', 'Failed job driver', { default: 'redis' })
  .option('--prefix <prefix>', 'Failed job key prefix', { default: 'failed_jobs' })
  .action(async (id: string, options: Record<string, any>) => {
    const manager = new FailedJobManager(options.driver, { prefix: options.prefix })
    if (id === 'all') {
      const result = await manager.retryAll()
      console.log(`Retried ${result.retried} job(s) (${result.failed} failed)`)
    }
    else {
      const ok = await manager.retry(id)
      console.log(ok ? `Retried failed job ${id}` : `Failed job ${id} not found or could not be retried`)
    }
  })

cli
  .command('flush', 'Delete all failed jobs (optionally older than --hours)')
  .option('--driver <driver>', 'Failed job driver', { default: 'redis' })
  .option('--hours <hours>', 'Only flush jobs older than N hours')
  .action(async (options: Record<string, any>) => {
    const manager = new FailedJobManager(options.driver)
    const hours = options.hours !== undefined ? Number(options.hours) : undefined
    await manager.flush(hours)
    console.log(hours !== undefined ? `Flushed failed jobs older than ${hours}h` : 'Flushed all failed jobs')
  })

cli.command('version', 'Show the version of the CLI').action(() => {
  console.log(version)
})

cli.version(version)
cli.help()
cli.parse()
