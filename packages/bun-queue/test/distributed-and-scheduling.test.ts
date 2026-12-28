import { afterEach, describe, expect, it } from 'bun:test'
import {
  BatchProcessor,
  CleanupService,
  CronScheduler,
  LeaderElection,
  MemoryRedisClient,
  MemoryStore,
  Metrics,
  Queue,
  QueueGroup,
  QueueObservable,
  WorkCoordinator,
} from '../src'

const openQueues: Queue<any>[] = []

function makeQueue<T = any>(name: string, store = new MemoryStore(), extra: Record<string, any> = {}): Queue<T> {
  const q = new Queue<T>(`${name}-${crypto.randomUUID().slice(0, 8)}`, {
    driver: 'memory',
    memory: { store },
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
    ...extra,
  })
  openQueues.push(q)
  return q
}

afterEach(async () => {
  for (const q of openQueues.splice(0)) {
    await q.close().catch(() => {})
  }
})

describe('CronScheduler', () => {
  it('parses range+step (1-10/2), Sunday 7, rejects trailing garbage and impossible dates', () => {
    const q = makeQueue('cron-parse')
    const scheduler = new CronScheduler(q)

    const parsed = scheduler.parseCronExpression('1-10/2 0 * * 7')
    expect(parsed.minute).toEqual([1, 3, 5, 7, 9])
    expect(parsed.hour).toEqual([0])
    expect(parsed.dayOfWeek).toEqual([0])

    expect(() => scheduler.parseCronExpression('5foo * * * *')).toThrow()
    expect(() => scheduler.parseCronExpression('0 0 30 2 *')).toThrow()
    expect(() => scheduler.parseCronExpression('0 0 31 4 *')).toThrow()
  })

  it('handles Jan 31 -> Feb rollover without skipping February and converts IANA timezones accurately', () => {
    const q = makeQueue('cron-tz')
    const scheduler = new CronScheduler(q)

    // Jan 31, 2026 23:59 UTC -> next match for `0 0 1 2 *` MUST be Feb 1, 2026 00:00 UTC (NOT March!)
    const febSchedule = scheduler.parseCronExpression('0 0 1 2 *')
    const febNext = scheduler.getNextExecutionTime(febSchedule, new Date('2026-01-31T23:59:00Z'))
    expect(febNext?.toISOString()).toBe('2026-02-01T00:00:00.000Z')

    // 2026-01-15T12:00:00Z is 07:00 EST in America/New_York; `30 7 * * *` should fire at 12:30Z (+30min)
    const nySchedule = scheduler.parseCronExpression('30 7 * * *')
    const nyNext = scheduler.getNextExecutionTime(nySchedule, new Date('2026-01-15T12:00:00Z'), 'America/New_York')
    expect(nyNext?.toISOString()).toBe('2026-01-15T12:30:00.000Z')

    // Midnight in America/New_York (EST = UTC-5) should be 05:00Z (not jump +1 day due to hour12:false "24")
    const midnightSchedule = scheduler.parseCronExpression('0 0 * * *')
    const midnightNext = scheduler.getNextExecutionTime(midnightSchedule, new Date('2026-01-15T04:55:00Z'), 'America/New_York')
    expect(midnightNext?.toISOString()).toBe('2026-01-15T05:00:00.000Z')
  })

  it('recurs via scheduleNextOccurrence and respects limit and unschedule()', async () => {
    const q = makeQueue('cron-recur')
    const scheduler = new CronScheduler(q)

    const id = await scheduler.schedule({
      cronExpression: '* * * * *',
      data: { tick: true },
      limit: 2,
    })

    const firstJob = await q.getJob((await scheduler.getSchedule(id))!.lastJobId!)
    expect(firstJob).not.toBeNull()
    expect(firstJob!.opts.repeat?.count).toBe(1)

    const secondId = await scheduler.scheduleNextOccurrence(firstJob!)
    expect(secondId).toStartWith(`${id}:run:`)
    expect(secondId).not.toBe(firstJob!.id)

    const secondJob = await q.getJob(secondId!)
    expect(secondJob!.opts.repeat?.count).toBe(2)

    // Limit of 2 reached -> no 3rd run
    const thirdId = await scheduler.scheduleNextOccurrence(secondJob!)
    expect(thirdId).toBeNull()

    // Unschedule stops future occurrences
    const id2 = await scheduler.schedule({ cronExpression: '* * * * *', data: { tick: true } })
    expect(await scheduler.unschedule(id2)).toBe(true)
    expect(await scheduler.unschedule('nonexistent-id')).toBe(false)
  })

  it('handles DST fall-back repeated hours without skipping (UTC- and UTC+), wrap-around weekday names, every intervals, and idempotent resumeSchedule', async () => {
    const q = makeQueue('cron-dst')
    const scheduler = new CronScheduler(q)

    // 1. America/New_York DST fall-back: 2025-11-02 01:30 occurs TWICE: 05:30Z (EDT) and 06:30Z (EST)
    const sched = scheduler.parseCronExpression('30 1 * * *')
    const first = scheduler.getNextExecutionTime(sched, new Date('2025-11-02T05:00:00Z'), 'America/New_York')
    expect(first?.toISOString()).toBe('2025-11-02T05:30:00.000Z')
    const second = scheduler.getNextExecutionTime(sched, new Date('2025-11-02T05:30:00Z'), 'America/New_York')
    expect(second?.toISOString()).toBe('2025-11-02T06:30:00.000Z')

    // 2. Europe/Berlin DST fall-back: 2025-10-26 02:30 occurs TWICE: 00:30Z (CEST) and 01:30Z (CET)
    const berlinSched = scheduler.parseCronExpression('30 2 * * *')
    const b1 = scheduler.getNextExecutionTime(berlinSched, new Date('2025-10-26T00:00:00Z'), 'Europe/Berlin')
    expect(b1?.toISOString()).toBe('2025-10-26T00:30:00.000Z')
    const b2 = scheduler.getNextExecutionTime(berlinSched, new Date('2025-10-26T00:30:00Z'), 'Europe/Berlin')
    expect(b2?.toISOString()).toBe('2025-10-26T01:30:00.000Z')

    // 3. Wrap-around weekday ranges: MON-SUN, FRI-SUN, SAT-MON
    expect(scheduler.parseCronExpression('0 9 * * MON-SUN').dayOfWeek).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(scheduler.parseCronExpression('0 9 * * FRI-SUN').dayOfWeek).toEqual([0, 5, 6])
    expect(scheduler.parseCronExpression('0 9 * * SAT-MON').dayOfWeek).toEqual([0, 1, 6])

    // 4. `every` interval schedule + persisted jobOptions across pause/resume + idempotent resumeSchedule
    const everyId = await scheduler.schedule({
      every: 60_000,
      data: { kind: 'interval' },
      attempts: 4,
      priority: 7,
      limit: 5,
    })
    // Resuming a non-paused schedule MUST be a no-op (returns false)
    expect(await scheduler.resumeSchedule(everyId)).toBe(false)
    expect(await scheduler.pauseSchedule(everyId)).toBe(true)
    expect(await scheduler.resumeSchedule(everyId)).toBe(true)
    const info = await scheduler.getSchedule(everyId)
    expect(info?.every).toBe(60_000)
    expect(info?.paused).toBe(false)
    const resumedJob = await q.getJob(info!.lastJobId!)
    expect(resumedJob?.opts.attempts).toBe(4)
    expect(resumedJob?.opts.priority).toBe(7)

    // 5. Ad-hoc `queue.add(data, { repeat: { cron } })` recurs without needing schedule()
    const adhoc = await q.add({ kind: 'adhoc' }, { repeat: { cron: '* * * * *', limit: 2, count: 1 } })
    const nextAdhocId = await scheduler.scheduleNextOccurrence(adhoc)
    expect((await q.getJob(nextAdhocId!))?.opts.repeat?.count).toBe(2)
  })
})

describe('LeaderElection & WorkCoordinator', () => {
  it('prevents split-brain heartbeats and worker-1 vs worker-10 stepDown prefix collision', async () => {
    const client = new MemoryRedisClient(new MemoryStore()) as any
    const leader10 = new LeaderElection(client, {
      keyPrefix: 'test:leader',
      instanceId: 'worker-10',
      heartbeatInterval: 500,
      leaderTimeout: 2000,
    })
    const leader1 = new LeaderElection(client, {
      keyPrefix: 'test:leader',
      instanceId: 'worker-1',
      heartbeatInterval: 500,
      leaderTimeout: 2000,
    })

    await leader10.start()
    await leader1.start()

    expect(leader10.isCurrentLeader()).toBe(true)
    expect(leader1.isCurrentLeader()).toBe(false)
    expect(await leader1.getCurrentLeader()).toBe('worker-10')
    expect(leader10.getCurrentTerm()).toBeGreaterThanOrEqual(1)

    // Stepping down worker-1 must NEVER remove worker-10's leadership
    await leader1.stepDown()
    expect(await leader10.getCurrentLeader()).toBe('worker-10')

    await leader1.stop()
    await leader10.stop()
    expect(await leader10.getCurrentLeader()).toBeNull()
  })

  it('exposes monotonic getFencingToken(), fences term CAS, and forwards leaderElected/leadershipLost via Queue', async () => {
    const store = new MemoryStore()
    const electedEvents: Array<{ id: string, term: number }> = []
    const lostEvents: string[] = []
    const q = makeQueue('hs-leader', store, {
      horizontalScaling: {
        enabled: true,
        instanceId: 'node-alpha',
        leaderElection: { heartbeatInterval: 100, leaderTimeout: 400 },
      },
    })
    q.events.on('leaderElected', (id, term) => electedEvents.push({ id, term }))
    q.events.on('leadershipLost', id => lostEvents.push(id))

    q.process(1, async () => 'ok')
    const deadline = Date.now() + 1500
    while (electedEvents.length === 0 && Date.now() < deadline) {
      await Bun.sleep(15)
    }
    expect(electedEvents.length).toBeGreaterThanOrEqual(1)
    expect(electedEvents[0].id).toBe('node-alpha')
    expect(electedEvents[0].term).toBeGreaterThanOrEqual(1)

    await q.close()
    expect(lostEvents).toContain('node-alpha')

    // Standalone LeaderElection fencing token check
    const client = new MemoryRedisClient(new MemoryStore()) as any
    const le = new LeaderElection(client, {
      keyPrefix: 'test:fence-leader',
      instanceId: 'node-1',
      heartbeatInterval: 100,
      leaderTimeout: 500,
    })
    expect(le.getFencingToken()).toBe(0)
    await le.start()
    expect(le.getFencingToken()).toBe(1)
    await le.stop()
    expect(le.getFencingToken()).toBe(0)
  })

  it('assigns >= 1 workers from backlog and prunes expired instances from Redis Set', async () => {
    const client = new MemoryRedisClient(new MemoryStore()) as any
    // Seed a stale expired instance ID in the set
    await client.send('SADD', ['test:coord:instances', 'dead-instance'])

    const coord = new WorkCoordinator(client, {
      keyPrefix: 'test:coord',
      instanceId: 'node-a',
      pollInterval: 200,
      jobsPerWorker: 5,
      maxWorkersPerInstance: 6,
      isLeader: () => true,
      getPendingJobCount: async () => 20,
    })

    await coord.start()
    expect(coord.getWorkerCount()).toBe(4) // ceil(20 / 5) = 4, never 0!

    const members = await client.send('SMEMBERS', ['test:coord:instances']) as string[]
    expect(members).toEqual(['node-a']) // dead-instance pruned!

    await coord.stop()
  })
})

describe('DeadLetterQueue', () => {
  it('preserves opts/timestamp, republishes cleanly with resetRetries, and clears atomically', async () => {
    const q = makeQueue<{ msg: string }>('dlq')
    const job = await q.add({ msg: 'fail-me' }, { attempts: 5, timeout: 1234 })
    await job.moveToFailed(new Error('fatal crash'))

    const dlq = q.getDeadLetterQueue()
    await dlq.moveToDeadLetter(job, 'Exhausted retries')

    const dlqJobs = await dlq.getJobs()
    expect(dlqJobs.length).toBe(1)
    expect(dlqJobs[0].opts.attempts).toBe(5)
    expect(dlqJobs[0].opts.timeout).toBe(1234)

    const republished = await dlq.republishJob(job.id, { resetRetries: true })
    expect(republished).not.toBeNull()
    expect(republished!.opts.attempts).toBe(5) // NOT clobbered to 0!
    expect(republished!.finishedOn).toBeUndefined()
    expect(republished!.failedReason).toBeUndefined()
    expect((await dlq.getJobs()).length).toBe(0)

    // Remove nonexistent returns false
    expect(await dlq.removeJob('does-not-exist')).toBe(false)

    // Clear removes all DLQ jobs cleanly
    const j2 = await q.add({ msg: 'a' })
    const j3 = await q.add({ msg: 'b' })
    await dlq.moveToDeadLetter(j2, 'err')
    await dlq.moveToDeadLetter(j3, 'err')
    await dlq.clear()
    expect((await dlq.getJobs()).length).toBe(0)
  })
})

describe('BatchProcessor, QueueGroup, CleanupService, Metrics & QueueObservable', () => {
  it('BatchProcessor preserves order, isolates from normal workers, claims atomically, and handles empty batches', async () => {
    const q = makeQueue<{ n: number }>('batch')
    const bp = new BatchProcessor(q)

    const batch = await bp.createBatch([{ n: 1 }, { n: 2 }, { n: 3 }], { batchSize: 2, jobId: 'shared-ignored' })
    expect(batch.jobs.map(j => j.data.n)).toEqual([1, 2, 3])
    // Batch jobs must NOT sit on normal waiting queue
    expect((await q.getJobCounts()).waiting).toBe(0)

    // Listener throwing on batchCompleted must NOT corrupt batch status to 'failed'
    q.events.on('batchCompleted', () => {
      throw new Error('listener bug')
    })

    const results = await bp.processBatch(batch.id, async jobs => jobs.map(j => j.data.n * 10))
    expect(results).toEqual([10, 20, 30])

    const fetched = await bp.getBatch(batch.id)
    expect(fetched?.status).toBe('completed')
    expect(fetched?.progress).toBe(100)

    // Second claim must reject
    await expect(bp.processBatch(batch.id, async () => [])).rejects.toThrow()

    // Empty batch completes immediately instead of getting stuck in 'active'
    const emptyBatch = await bp.createBatch([])
    expect(await bp.processBatch(emptyBatch.id, async () => [])).toEqual([])
    expect((await bp.getBatch(emptyBatch.id))?.status).toBe('completed')
  })

  it('QueueGroup handles colons in prefix/name, enforces pending-only limit, and closes workers cleanly', async () => {
    const store = new MemoryStore()
    const q1 = makeQueue<{ v: number }>('g1', store, { prefix: 'app:prod' })
    const q2 = makeQueue<{ v: number }>('g2', store, { prefix: 'app:prod' })
    const group = new QueueGroup('app:prod', q1.redisClient)

    await group.addQueue(q1, { name: 'team:emails', limit: 2, maxConcurrency: 1 })
    await group.addQueue(q2, { name: 'team:emails', limit: 2, maxConcurrency: 1 })

    const all = await group.getAllGroups()
    expect(all.length).toBe(1)
    expect(all[0].name).toBe('team:emails')

    await group.addJobToGroup('team:emails', { v: 1 })
    await expect(group.addJobToGroup('team:emails', { v: 2 })).rejects.toThrow('limit')

    await group.processGroup('team:emails', async job => job.data.v)
    await group.closeAll()
  })

  it('CleanupService preserves keepJobs:true without over-deleting normal jobs', async () => {
    const q = makeQueue<{ idx: number }>('cleanup')
    const kept = await q.add({ idx: 0 }, { keepJobs: true })
    const n1 = await q.add({ idx: 1 })
    const n2 = await q.add({ idx: 2 })
    await kept.moveToCompleted('ok')
    await n1.moveToCompleted('ok')
    await n2.moveToCompleted('ok')

    const cleaner = new CleanupService(q, { maxCompletedJobs: 1, completedJobLifetime: 60_000 })
    await cleaner.cleanup()

    // Kept job stays + 1 newest normal job stays (2 total completed)
    expect(await q.getJob(kept.id)).not.toBeNull()
    expect((await q.getJobs('completed')).length).toBe(2)
    await cleaner.stop()
  })

  it('Metrics reports delta processedRate (0 when idle) and returns deep copies', async () => {
    const q = makeQueue('metrics')
    const j1 = await q.add({ a: 1 })
    await j1.moveToCompleted('ok')

    const metrics = new Metrics(q, 60_000)
    await metrics.collectMetrics()
    // Second collection with zero new completions -> processedRate MUST be 0 (not cumulative!)
    await metrics.collectMetrics()
    const snap = await metrics.getMetrics()
    expect(snap.processedRate).toBe(0)
    const lenBefore = snap.completed.length
    snap.completed.push(9999)
    expect((await metrics.getMetrics()).completed.length).toBe(lenBefore)
    metrics.stop()
  })

  it('QueueObservable stops cleanly without resurrecting timers and deletes :stats on remove', async () => {
    const store = new MemoryStore()
    const q = makeQueue('obs', store)
    const observable = new QueueObservable('app', q.redisClient)

    const obs = await observable.createObservable([q], { interval: 50, autoStart: true })
    await Bun.sleep(70)
    await observable.stopObservable(obs.id)

    const list = await observable.getAllObservables()
    expect(list.length).toBe(1)
    expect(list[0].id).toBe(obs.id)

    await observable.removeObservable(obs.id)
    expect(await observable.getObservableStats(obs.id)).toBeNull()
    expect((await observable.getAllObservables()).length).toBe(0)
    await observable.closeAll()
  })
})
