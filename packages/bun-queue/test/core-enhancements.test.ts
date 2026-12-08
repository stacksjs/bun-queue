import { afterEach, describe, expect, it } from 'bun:test'
import {
  backoffDelay,
  CronScheduler,
  JobEvents,
  MemoryStore,
  Queue,
  QueueManager,
  QueueWorker,
  WorkCoordinator,
} from '../src'

const openQueues: Queue<any>[] = []
const openManagers: QueueManager[] = []

afterEach(async () => {
  for (const q of openQueues.splice(0)) {
    await q.close().catch(() => {})
  }
  for (const m of openManagers.splice(0)) {
    await m.closeAll().catch(() => {})
  }
})

describe('Core Queue, Worker, Cron, Metrics & Coordinator Enhancements', () => {
  it('supports addBulk, job logs, updateData, getState, getDependencyValues, waitUntilFinished, drain, and obliterate', async () => {
    const store = new MemoryStore()
    const q = new Queue<{ step: string, val?: number }>('enhancements', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: true, collectInterval: 60_000 },
    })
    openQueues.push(q)

    // Bulk enqueue
    const bulk = await q.addBulk([
      { data: { step: 'first', val: 10 }, options: { jobId: 'parent-1' } },
      { data: { step: 'second', val: 20 }, options: { jobId: 'child-1', dependsOn: 'parent-1' } },
    ])
    expect(bulk.length).toBe(2)

    expect(await bulk[0].getState()).toBe('waiting')
    expect(await bulk[1].getState()).toBe('dependency-wait')

    // updateData + job logs
    await bulk[0].updateData({ step: 'first-updated', val: 15 })
    await bulk[0].log('starting step')
    await bulk[0].log('midway checkpoint')
    const logs = await bulk[0].getLogs()
    expect(logs.length).toBe(2)
    expect(logs[0]).toContain('starting step')

    // Process jobs and await waitUntilFinished + getDependencyValues
    let depValuesSeen: Record<string, unknown> = {}
    q.process(2, async (job) => {
      if (job.id === 'child-1') {
        depValuesSeen = await job.getDependencyValues()
        return { combined: (depValuesSeen['parent-1'] as any)?.doubled + (job.data.val || 0) }
      }
      return { doubled: (job.data.val || 0) * 2 }
    })

    const childResult = await bulk[1].waitUntilFinished(3000)
    expect(depValuesSeen['parent-1']).toEqual({ doubled: 30 })
    expect(childResult).toEqual({ combined: 50 })
    expect(await bulk[1].getState()).toBe('completed')

    // Metrics latency quantiles
    const m = await q.getMetrics()
    expect(m?.processingTime.count).toBeGreaterThanOrEqual(2)

    // Pause, drain waiting jobs, and obliterate all state
    await q.pause({ waitForActive: true })
    await q.add({ step: 'pending-1' })
    await q.drain()
    expect((await q.getJobCounts()).waiting).toBe(0)

    await q.obliterate()
    const countsAfter = await q.getJobCounts()
    expect(countsAfter.completed).toBe(0)
  })

  it('aborts job.signal on timeout and handles onDependencyFail: fail | ignore', async () => {
    const store = new MemoryStore()
    const q = new Queue<{ kind: string }>('signals', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    openQueues.push(q)

    let aborted = false
    const slowJob = await q.add({ kind: 'slow' }, { timeout: 60, attempts: 1 })
    q.process(1, async (job) => {
      if (job.data.kind === 'slow') {
        job.signal?.addEventListener('abort', () => { aborted = true })
        await Bun.sleep(250)
      }
      if (job.data.kind === 'fail-parent') {
        throw new Error('parent exploded')
      }
      return 'ok'
    })

    await Bun.sleep(150)
    expect(aborted).toBe(true)
    expect(await slowJob.getState()).toBe('failed')

    // onDependencyFail: 'fail' cascades failure; 'ignore' unblocks anyway
    const parent = await q.add({ kind: 'fail-parent' }, { jobId: 'p-fail', attempts: 1 })
    const failChild = await q.add({ kind: 'child-fail' }, { jobId: 'c-fail', dependsOn: parent.id, onDependencyFail: 'fail' })
    const ignoreChild = await q.add({ kind: 'child-ignore' }, { jobId: 'c-ignore', dependsOn: parent.id, onDependencyFail: 'ignore' })

    const ignoreResult = await ignoreChild.waitUntilFinished(2000)
    expect(ignoreResult).toBe('ok')
    expect(await failChild.getState()).toBe('failed')
  })

  it('supports clusterHashTags key prefixing, backoffDelay jitter, and JobEvents.once()', async () => {
    const store = new MemoryStore()
    const q = new Queue('tagged', {
      driver: 'memory',
      memory: { store },
      clusterHashTags: true,
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    openQueues.push(q)
    expect(q.keyPrefix).toBe('queue:{tagged}')

    // Backoff jitter stays within [base * (1 - jitter), base * (1 + jitter)]
    // attemptsMade=2 -> exponential base = 1000 * 2^(2-1) = 2000
    const sample = backoffDelay({ type: 'exponential', delay: 1000, jitter: 0.25 }, 2)
    expect(sample).toBeGreaterThanOrEqual(1500)
    expect(sample).toBeLessThanOrEqual(2500)

    // JobEvents.once() fires exactly once and does not leak
    const events = new JobEvents('test-events', 'silent')
    let count = 0
    events.once('jobAdded', () => { count++ })
    events.emitJobAdded('j1', 'q')
    events.emitJobAdded('j2', 'q')
    expect(count).toBe(1)
  })

  it('handles CronScheduler macros, named days/months, Feb 29 leap year, pause/resume/list, and unschedule guard', async () => {
    const store = new MemoryStore()
    const q = new Queue('cron-test', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    openQueues.push(q)

    const cron = new CronScheduler(q)

    // Macros and named days/months
    const nextDaily = cron.getNextExecutionTime(cron.parseCronExpression('@daily'), new Date('2026-03-10T14:30:00Z'), 'UTC')
    expect(nextDaily?.toISOString()).toBe('2026-03-11T00:00:00.000Z')

    const nextNamed = cron.getNextExecutionTime(cron.parseCronExpression('0 9 * JAN MON'), new Date('2026-01-01T00:00:00Z'), 'UTC')
    expect(nextNamed?.getUTCMonth()).toBe(0)
    expect(nextNamed?.getUTCDay()).toBe(1)
    expect(nextNamed?.getUTCHours()).toBe(9)

    // Feb 29 leap year jumps cleanly to 2028-02-29
    const leap = cron.getNextExecutionTime(cron.parseCronExpression('0 0 29 2 *'), new Date('2026-03-01T00:00:00Z'), 'UTC')
    expect(leap?.getUTCFullYear()).toBe(2028)
    expect(leap?.getUTCMonth()).toBe(1)
    expect(leap?.getUTCDate()).toBe(29)

    // Schedule, list, pause, resume, unschedule
    const id = await cron.schedule({ cronExpression: '@hourly', data: { task: 'report' }, jobId: 'hourly-report' })
    const listed = await cron.listSchedules()
    expect(listed.some(s => s.id === id)).toBe(true)

    expect(await cron.pauseSchedule(id)).toBe(true)
    expect((await cron.getSchedule(id))?.paused).toBe(true)
    expect(await cron.resumeSchedule(id)).toBe(true)
    expect((await cron.getSchedule(id))?.paused).toBe(false)

    expect(await cron.unschedule(id)).toBe(true)
    expect((await cron.listSchedules()).some(s => s.id === id)).toBe(false)
  })

  it('distributes workers proportionally without exceeding budget in WorkCoordinator', async () => {
    const store = new MemoryStore()
    const q = new Queue('coord-q', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    openQueues.push(q)

    const coord = new WorkCoordinator(q.redisClient, {
      keyPrefix: `${q.keyPrefix}:coord`,
      instanceId: 'node-1',
      maxWorkersPerInstance: 10,
      pollInterval: 60_000,
    })

    const now = Date.now()
    const plan = coord.calculateWorkerDistribution([
      { id: 'node-1', workersAssigned: 1, maxWorkers: 10, lastHeartbeat: now, jobsPerWorker: 10 },
      { id: 'node-2', workersAssigned: 1, maxWorkers: 10, lastHeartbeat: now, jobsPerWorker: 10 },
    ], 10)
    expect(plan['node-1']).toBe(5)
    expect(plan['node-2']).toBe(5)
    await coord.stop()
  })

  it('supports weighted queue strategies and concurrency > 1 in QueueWorker', async () => {
    const store = new MemoryStore()
    const manager = new QueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', memory: { store }, logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })
    openManagers.push(manager)

    const high = manager.connection('memory').queue('high')
    const low = manager.connection('memory').queue('low')
    await high.add({ name: 'noop', data: { q: 'high' } })
    await low.add({ name: 'noop', data: { q: 'low' } })

    const worker = new QueueWorker(manager, {
      connection: 'memory',
      queue: ['high:3', 'low:1'],
      queueStrategy: 'weighted',
      concurrency: 2,
      stopWhenEmpty: true,
      sleep: 5,
    })
    await worker.work()
    const stats = worker.getStats()
    expect(stats.isRunning).toBe(false)
    await worker.close()
  })
})
