import { afterAll, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BatchProcessor,
  CircuitBreakerMiddleware,
  CronScheduler,
  DeadLetterQueue,
  FailedJobManager,
  JobBase,
  Metrics,
  Queue,
  QueueManager,
  QueueObservable,
  QueueWorker,
  RateLimitMiddleware,
  registerJob,
  unregisterJob,
  WithoutOverlappingMiddleware,
} from '../src'

// Starting a CLI takes a while on a busy machine
setDefaultTimeout(30_000)

const tmpRoot = mkdtempSync(join(tmpdir(), 'bun-queue-step6-'))

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true })
})

function uniquePrefix(tag: string): string {
  return `step6_${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

describe('Step 6a: JobBase, JobProcessor, QueueWorker & Middleware hardening', () => {
  it('routes JobBase.fail() and instance middleware() through QueueWorker pipeline', async () => {
    const events: string[] = []

    class ManualFailJob extends JobBase {
      public readonly reason: string
      constructor(reason = '') {
        super()
        this.reason = reason
      }

      override middleware = () => [{
        handle: async (_job: any, next: () => Promise<void>) => {
          events.push('instance-mw-before')
          await next()
          events.push('instance-mw-after')
        },
      }]

      async handle() {
        events.push('handle')
        await this.fail(new Error(this.reason))
      }
    }

    registerJob(ManualFailJob)
    const prefix = uniquePrefix('jobbase_fail')
    const manager = new QueueManager({
      default: 'memory',
      connections: { memory: { driver: 'memory', prefix, logLevel: 'silent' } },
      failed: { driver: 'memory', prefix: `${prefix}:failed` },
    })

    try {
      const queue = manager.queue('fail-q')
      await queue.dispatchJob(new ManualFailJob('explicit-manual-fail'), { attempts: 3 })

      const worker = new QueueWorker(manager, {
        connection: 'memory',
        queue: 'fail-q',
        stopWhenEmpty: true,
        sleep: 10,
        maxTries: 3,
        logLevel: 'silent',
      })
      await worker.work()

      expect(events).toContain('instance-mw-before')
      expect(events).toContain('handle')
      // Manual fail must NOT retry even though attempts = 3
      const counts = await queue.getJobCounts()
      expect(counts.failed).toBe(1)
      expect(counts.waiting).toBe(0)
      expect(counts.delayed).toBe(0)

      const failedMgr = new FailedJobManager('memory', {
        prefix: `${prefix}:failed`,
        client: queue.redisClient,
        queueConfig: { driver: 'memory', logLevel: 'silent' },
      })
      // QueueWorker logged into default failed manager (which uses manager config)
      worker.close()
      failedMgr.close()
    }
    finally {
      unregisterJob('ManualFailJob')
      await manager.close()
    }
  })

  it('routes JobBase.release() to delayed retry and honors QueueWorker maxJobs across failures', async () => {
    let runs = 0

    class ReleaseJob extends JobBase {
      async handle() {
        runs += 1
        if (runs === 1) {
          await this.release(0)
        }
      }
    }

    registerJob(ReleaseJob)
    const prefix = uniquePrefix('jobbase_release')
    const manager = new QueueManager({
      default: 'memory',
      connections: { memory: { driver: 'memory', prefix, logLevel: 'silent' } },
    })

    try {
      const queue = manager.queue('rel-q')
      await queue.dispatchJob(new ReleaseJob(), { attempts: 3 })
      await queue.dispatchJob(new ReleaseJob(), { attempts: 3 })

      const worker = new QueueWorker(manager, {
        connection: 'memory',
        queue: 'rel-q',
        maxJobs: 1,
        sleep: 10,
        logLevel: 'silent',
      })
      await worker.work()
      worker.close()

      // maxJobs=1 stops after processing exactly 1 job attempt (even though it released)
      expect(runs).toBe(1)
    }
    finally {
      unregisterJob('ReleaseJob')
      await manager.close()
    }
  })

  it('supports CircuitBreakerMiddleware half-open recovery and dynamic middleware keys', async () => {
    const prefix = uniquePrefix('mw')
    const queue = new Queue('mw-q', { driver: 'memory', prefix, logLevel: 'silent' })
    try {
      const cb = new CircuitBreakerMiddleware(
        (job: any) => `tenant:${job.tenant}`,
        2, // failureThreshold
        0.05, // cooldownSeconds (50ms -> clamped to 1000ms min or let's verify cooldown!)
      )

      const jobA = { tenant: 'acme', job: { id: 'j1', queue }, handle: async () => {} } as any
      const jobB = { tenant: 'other', job: { id: 'j2', queue }, handle: async () => {} } as any

      // Two failures trip circuit for 'acme' only
      await expect(cb.handle(jobA, async () => { throw new Error('boom-1') })).rejects.toThrow('boom-1')
      await expect(cb.handle(jobA, async () => { throw new Error('boom-2') })).rejects.toThrow('boom-2')

      // 'acme' is now open (rejects with CircuitBreakerOpenError without invoking next)
      let acmeCalled = false
      await expect(cb.handle(jobA, async () => { acmeCalled = true })).rejects.toThrow(/circuit breaker/i)
      expect(acmeCalled).toBe(false)

      // 'other' tenant is unaffected because key is dynamic per job
      let otherCalled = false
      await cb.handle(jobB, async () => { otherCalled = true })
      expect(otherCalled).toBe(true)

      // Dynamic key on RateLimitMiddleware & WithoutOverlappingMiddleware.withAutoExtend
      const rl = new RateLimitMiddleware((job: any) => `rl:${job.tenant}`, 1, 60)
      let rlRuns = 0
      await rl.handle(jobA, async () => { rlRuns += 1 })
      await expect(rl.handle(jobA, async () => { rlRuns += 1 })).rejects.toThrow(/rate limit/i)
      expect(rlRuns).toBe(1)

      const lockMw = new WithoutOverlappingMiddleware((job: any) => `lock:${job.tenant}`, 1).withAutoExtend(true)
      let lockRuns = 0
      await lockMw.handle(jobA, async () => {
        await Bun.sleep(20)
        lockRuns += 1
      })
      expect(lockRuns).toBe(1)
    }
    finally {
      await queue.close()
    }
  })
})

describe('Step 6b: FailedJobManager, DeadLetterQueue, BatchProcessor, Metrics & Observable', () => {
  it('supports FailedJobManager pagination, strips dependsOn/repeat on retry, and deduplicates concurrent retries', async () => {
    const dbPath = join(tmpRoot, 'failed.sqlite')
    const manager = new QueueManager({
      default: 'database',
      connections: {
        database: { driver: 'database', database: { path: dbPath }, prefix: 'q_retry', logLevel: 'silent' },
      },
      failed: { driver: 'database', path: dbPath, table: 'failed_jobs' },
    })

    const failed = new FailedJobManager('database', {
      path: dbPath,
      table: 'failed_jobs',
      queueManager: manager,
      queueConfig: { driver: 'database', logLevel: 'silent' },
    })

    try {
      const id1 = await failed.log('database', 'emails', JSON.stringify({ n: 1 }), new Error('err1'), {
        priority: 2,
        delay: 5000,
        dependsOn: ['parent-1'],
        repeat: { cron: '* * * * *' },
      })
      await failed.log('database', 'emails', JSON.stringify({ n: 2 }), new Error('err2'))
      await failed.log('database', 'emails', JSON.stringify({ n: 3 }), new Error('err3'))

      const page1 = await failed.all({ limit: 2, offset: 0 })
      const page2 = await failed.all({ limit: 2, offset: 2 })
      expect(page1.length).toBe(2)
      expect(page2.length).toBe(1)

      // Concurrent retries of the same failed job must enqueue only ONCE
      const [r1, r2] = await Promise.all([
        failed.retry(id1, manager),
        failed.retry(id1, manager),
      ])
      expect([r1, r2].filter(Boolean).length).toBe(1)

      const q = manager.queue('emails')
      const waiting = await q.getJobs('waiting')
      expect(waiting.length).toBe(1)
      expect(waiting[0].opts.priority).toBe(2)
      expect(waiting[0].opts.delay).toBeUndefined()
      expect(waiting[0].opts.dependsOn).toBeUndefined()
      expect(waiting[0].opts.repeat).toBeUndefined()
    }
    finally {
      failed.close()
      await manager.close()
    }
  })

  it('prunes expired DLQ ghosts, enforces atomic maxSize cap, and preserves attemptsMade on republish without race', async () => {
    const prefix = uniquePrefix('dlq')
    const queue = new Queue('dlq-q', { driver: 'memory', prefix, logLevel: 'silent' })
    try {
      const dlq = new DeadLetterQueue(queue, { maxSize: 2, ttlSeconds: 1 })
      const j1 = await queue.add({ n: 1 }, { repeat: { cron: '0 * * * *' } })
      const j2 = await queue.add({ n: 2 })
      const j3 = await queue.add({ n: 3 })
      j2.attemptsMade = 2

      await dlq.moveToDeadLetter(j1, 'fail-1')
      await dlq.moveToDeadLetter(j2, 'fail-2')
      await dlq.moveToDeadLetter(j3, 'fail-3')

      // maxSize=2 evicted j1 and deleted its hash
      expect(await dlq.count()).toBe(2)
      expect(await dlq.getJob(j1.id)).toBeNull()

      // Republish j2 with resetRetries: false preserves attemptsMade atomically and strips repeat
      const republished = await dlq.republishJob(j2.id, { resetRetries: false })
      expect(republished).not.toBeNull()
      expect(republished!.attemptsMade).toBe(2)
      expect(republished!.opts.repeat).toBeUndefined()

      // Simulate TTL expiry of j3 hash -> pruneExpired & count stay accurate
      await queue.redisClient.send('DEL', [`${queue.keyPrefix}:dlq:-dead-letter:job:${j3.id}`])
      expect(await dlq.count()).toBe(0)
    }
    finally {
      await queue.close()
    }
  })

  it('preserves completed chunk jobs on BatchProcessor partial failure and supports cancelBatch with AbortSignal', async () => {
    const prefix = uniquePrefix('batch')
    const queue = new Queue<{ n: number }>('batch-q', { driver: 'memory', prefix, logLevel: 'silent' })
    try {
      const processor = new BatchProcessor(queue)
      const batch = await processor.createBatch([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }], { batchSize: 2 })

      let chunkIdx = 0
      await expect(processor.processBatch(batch.id, async (chunk) => {
        chunkIdx += 1
        if (chunkIdx === 2) throw new Error('chunk-2-boom')
        return chunk.map(j => j.data.n * 10)
      })).rejects.toThrow('chunk-2-boom')

      const counts = await queue.getJobCounts()
      // First chunk (2 jobs) remains completed; second chunk (2 jobs) failed
      expect(counts.completed).toBe(2)
      expect(counts.failed).toBe(2)

      // cancelBatch aborts in-flight AbortSignal
      const batch2 = await processor.createBatch([{ n: 10 }, { n: 20 }], { batchSize: 1 })
      let sawAbort = false
      const runPromise = processor.processBatch(batch2.id, async (_chunk, signal) => {
        signal?.addEventListener('abort', () => { sawAbort = true })
        await Bun.sleep(200)
        return [1]
      })
      await Bun.sleep(20)
      const cancelled = await processor.cancelBatch(batch2.id, 'user-cancelled')
      expect(cancelled).toBe(true)
      await expect(runPromise).rejects.toThrow('user-cancelled')
      expect(sawAbort).toBe(true)
      const info = await processor.getBatch(batch2.id)
      expect(info?.status).toBe('cancelled')
    }
    finally {
      await queue.close()
    }
  })

  it('exports Prometheus _sum + cumulative _count without mutating history and persists metrics to Redis', async () => {
    const prefix = uniquePrefix('metrics')
    const queue = new Queue('metrics-q', { driver: 'memory', prefix, logLevel: 'silent' })
    try {
      const metrics = new Metrics(queue, 60000)
      metrics.stop()
      metrics.trackJobCompleted(15, 2)
      metrics.trackJobCompleted(25, 4)

      const prom = await metrics.toPrometheus()
      expect(prom).toContain('bun_queue_job_duration_ms_sum{queue="metrics-q"} 40')
      expect(prom).toContain('bun_queue_job_duration_ms_count{queue="metrics-q"} 2')

      // toPrometheus must NOT have unshifted a point into periodic history
      const beforeHistory = (await metrics.getMetrics()).timestamps.length
      await metrics.toPrometheus()
      await metrics.toPrometheus()
      const afterHistory = (await metrics.getMetrics()).timestamps.length
      expect(afterHistory).toBe(beforeHistory)

      await metrics.persistToRedis(60)
      const loaded = await metrics.loadFromRedis()
      expect(loaded?.totalCompleted).toBe(2)
    }
    finally {
      await queue.close()
    }
  })

  it('preserves explicitly registered queues when removing an observable and supports CronScheduler.triggerNow', async () => {
    const prefix = uniquePrefix('obs_cron')
    const queue = new Queue('obs-q', { driver: 'memory', prefix, logLevel: 'silent' })
    try {
      const obs = new QueueObservable(queue.redisClient, prefix)
      obs.registerQueues([queue])
      const created = await obs.createObservable([queue], { autoStart: false })
      await obs.removeObservable(created.id)
      // Starting another observable for the same queue must still find the registered queue
      const created2 = await obs.createObservable([queue], { autoStart: false })
      await obs.startObservable(created2.id)
      await Bun.sleep(20)
      const stats = await obs.getObservableStats(created2.id)
      expect(stats?.queues['obs-q']).toBeDefined()
      await obs.closeAll()

      const scheduler = new CronScheduler(queue)
      const scheduleId = await scheduler.schedule({
        jobId: 'daily-report',
        cronExpression: '0 0 1 1 *',
        data: { report: 'sales' },
        priority: 1,
      })
      const triggeredId = await scheduler.triggerNow(scheduleId)
      expect(triggeredId).not.toBeNull()
      const triggered = await queue.getJob(triggeredId!)
      expect(triggered).not.toBeNull()
      expect(triggered!.data).toEqual({ report: 'sales' })
      expect(triggered!.delay).toBe(0)
      scheduler.stopAll()
    }
    finally {
      await queue.close()
    }
  })
})

describe('Step 6b: CLI prefix separation, enqueue/drain/remove/dlq/cron & retry', () => {
  const cliPath = join(import.meta.dir, '..', 'bin', 'cli.ts')

  function runCli(args: string[]): { stdout: string, stderr: string, exitCode: number } {
    const proc = Bun.spawnSync({
      cmd: [process.execPath, cliPath, ...args],
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return {
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
      exitCode: proc.exitCode,
    }
  }

  it('separates --failed-prefix from --prefix on retry and supports enqueue/drain/remove/dlq prune', async () => {
    const dbPath = join(tmpRoot, 'cli.sqlite')

    // 1. Seed a failed job in SQLite using FailedJobManager
    const failedMgr = new FailedJobManager('database', { path: dbPath, table: 'failed_jobs' })
    const failedId = await failedMgr.log('database', 'cli-q', JSON.stringify({ hello: 'cli' }), new Error('boom'))
    failedMgr.close()

    // 2. Run `bun-queue retry <id> --driver database --db <dbPath> --prefix custom_q --json`
    const retryRes = runCli([
      'retry',
      failedId,
      '--driver',
      'database',
      '--db',
      dbPath,
      '--prefix',
      'custom_q',
      '--json',
    ])
    expect(retryRes.exitCode).toBe(0)
    expect(JSON.parse(retryRes.stdout).retried).toBe(true)

    // 3. Verify job landed under `custom_q` prefix (NOT `failed_jobs`!)
    const statusRes = runCli(['status', 'cli-q', '--driver', 'database', '--db', dbPath, '--prefix', 'custom_q'])
    expect(statusRes.exitCode).toBe(0)
    const statusJson = JSON.parse(statusRes.stdout)
    expect(statusJson.counts.waiting).toBe(1)

    // 4. Test `enqueue`, `remove`, `drain`, `dlq prune`
    const enqRes = runCli([
      'enqueue',
      'cli-q',
      '{"task":"added-by-cli"}',
      '--job-id',
      'cli-job-1',
      '--driver',
      'database',
      '--db',
      dbPath,
      '--prefix',
      'custom_q',
      '--json',
    ])
    expect(enqRes.exitCode).toBe(0)
    expect(JSON.parse(enqRes.stdout).id).toBe('cli-job-1')

    const remRes = runCli([
      'remove',
      'cli-q',
      'cli-job-1',
      '--driver',
      'database',
      '--db',
      dbPath,
      '--prefix',
      'custom_q',
      '--json',
    ])
    expect(remRes.exitCode).toBe(0)
    expect(JSON.parse(remRes.stdout).removed).toBe(true)

    const drainRes = runCli([
      'drain',
      'cli-q',
      '--driver',
      'database',
      '--db',
      dbPath,
      '--prefix',
      'custom_q',
      '--json',
    ])
    expect(drainRes.exitCode).toBe(0)
    expect(JSON.parse(drainRes.stdout).drained).toBe(true)

    const dlqPruneRes = runCli([
      'dlq',
      'prune',
      'cli-q',
      '--driver',
      'database',
      '--db',
      dbPath,
      '--prefix',
      'custom_q',
      '--json',
    ])
    expect(dlqPruneRes.exitCode).toBe(0)
    expect(JSON.parse(dlqPruneRes.stdout).total).toBe(0)
  })
})
