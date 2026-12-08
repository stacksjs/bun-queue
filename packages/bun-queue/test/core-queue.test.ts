import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DeadLetterQueue, MemoryStore, Queue } from '../src'

const openQueues: Queue<any>[] = []
const redisEnabled = Boolean(process.env.REDIS_URL)
const driverMatrix: Array<'memory' | 'database' | 'redis'> = redisEnabled
  ? ['memory', 'database', 'redis']
  : ['memory', 'database']

function createQueue<T = any>(name: string, options: Record<string, any> = {}): Queue<T> {
  const q = new Queue<T>(`${name}-${crypto.randomUUID().slice(0, 8)}`, {
    driver: 'memory',
    memory: { store: options.store ?? new MemoryStore() },
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
    ...options,
  })
  openQueues.push(q)
  return q
}

afterEach(async () => {
  for (const q of openQueues.splice(0)) {
    await q.empty().catch(() => {})
    await q.close().catch(() => {})
  }
})

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return
    await Bun.sleep(15)
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

describe.each(driverMatrix)('Core Queue Engine (%s driver)', (driver) => {
  const makeQueue = <T = any>(name: string, opts: Record<string, any> = {}): Queue<T> => {
    const driverOpts = driver === 'memory'
      ? { memory: { store: new MemoryStore() } }
      : driver === 'database'
        ? { database: { path: ':memory:' } }
        : { redis: { url: process.env.REDIS_URL } }

    const q = new Queue<T>(`${name}-${crypto.randomUUID().slice(0, 8)}`, {
      driver,
      ...driverOpts,
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
      ...opts,
    })
    openQueues.push(q)
    return q
  }

  it('processes default jobs in strict FIFO order and lifo:true jobs first', async () => {
    const q = makeQueue<{ seq: number }>('fifo')
    await q.add({ seq: 1 })
    await q.add({ seq: 2 })
    await q.add({ seq: 3 })
    await q.add({ seq: 99 }, { lifo: true })

    const order: number[] = []
    q.process(1, async (job) => {
      order.push(job.data.seq)
      return job.data.seq
    })

    await waitFor(() => order.length === 4)
    expect(order).toEqual([99, 1, 2, 3])
  })

  it('removes jobs cleanly when multiple jobs exist (zero WRONGTYPE)', async () => {
    const q = makeQueue<{ n: number }>('remove')
    const j1 = await q.add({ n: 1 })
    const j2 = await q.add({ n: 2 })
    const j3 = await q.add({ n: 3 })

    await q.removeJob(j2.id)
    expect(await q.getJob(j2.id)).toBeNull()
    expect((await q.getJob(j1.id))?.data.n).toBe(1)
    expect((await q.getJob(j3.id))?.data.n).toBe(3)

    const removed = await q.bulkRemove([j1.id, j3.id])
    expect(removed).toBe(2)
    expect((await q.getJobCounts()).waiting).toBe(0)
  })

  it('separates queue-level pause() from per-job bulkPause()/bulkResume()', async () => {
    const q = makeQueue<{ n: number }>('pause')
    const j1 = await q.add({ n: 1 })
    const j2 = await q.add({ n: 2 })

    // Pause single job via bulkPause — queue itself must NOT be paused!
    expect(await q.bulkPause([j1.id])).toBe(1)
    expect(await q.isPaused()).toBe(false)

    // Queue-level pause() + resume() must NOT throw WRONGTYPE or delete j1 from paused list
    await q.pause()
    expect(await q.isPaused()).toBe(true)
    await q.resume()
    expect(await q.isPaused()).toBe(false)

    const pausedJobs = await q.getJobs('paused')
    expect(pausedJobs.map(j => j.id)).toEqual([j1.id])

    // j2 runs while j1 remains individually paused
    const ran: string[] = []
    q.process(1, async (job) => {
      ran.push(job.id)
      return true
    })
    await waitFor(() => ran.length === 1)
    expect(ran).toEqual([j2.id])

    // Resume j1
    expect(await q.bulkResume([j1.id])).toBe(1)
    await waitFor(() => ran.length === 2)
    expect(ran).toEqual([j2.id, j1.id])
  })

  it('retries failed jobs with backoff without leaving them in the failed list', async () => {
    const q = makeQueue<{ task: string }>('retry')
    let attempts = 0

    await q.add({ task: 'flaky' }, {
      attempts: 3,
      backoff: { type: 'fixed', delay: 30 },
    })

    q.process(1, async () => {
      attempts += 1
      if (attempts < 3) {
        throw new Error(`Transient error ${attempts}`)
      }
      return 'recovered'
    })

    await waitFor(async () => (await q.getJobCounts()).completed === 1)
    const counts = await q.getJobCounts()
    expect(attempts).toBe(3)
    expect(counts.completed).toBe(1)
    expect(counts.failed).toBe(0)
    expect(counts.delayed).toBe(0)

    const completed = await q.getJobs('completed')
    expect(completed[0].returnvalue).toBe('recovered')
    expect(completed[0].failedReason).toBeUndefined()
  })

  it('enforces job dependencies, does not unblock on failed dependency, and unblocks at most once', async () => {
    const q = makeQueue<{ step: string }>('deps')
    const parent1 = await q.add({ step: 'p1' }, { attempts: 1 })
    const parent2 = await q.add({ step: 'p2' }, { attempts: 1 })
    const child = await q.add({ step: 'child' }, { dependsOn: [parent1.id, parent2.id], attempts: 1 })

    const executed: string[] = []
    q.process(2, async (job) => {
      executed.push(job.data.step)
      return job.data.step
    })

    await waitFor(() => executed.includes('child'))
    await Bun.sleep(60)
    expect(executed.filter(s => s === 'child').length).toBe(1)
    expect(executed.indexOf('child')).toBeGreaterThan(executed.indexOf('p1'))
    expect(executed.indexOf('child')).toBeGreaterThan(executed.indexOf('p2'))
    expect(child.dependencies).toEqual([parent1.id, parent2.id])

    // Failed dependency must NOT unblock dependent
    const qFail = makeQueue<{ step: string }>('deps-fail')
    const failParent = await qFail.add({ step: 'boom' }, { attempts: 1 })
    await qFail.add({ step: 'never' }, { dependsOn: failParent.id, attempts: 1 })

    const ranFail: string[] = []
    qFail.process(1, async (job) => {
      ranFail.push(job.data.step)
      if (job.data.step === 'boom') throw new Error('parent failed')
    })

    await waitFor(async () => (await qFail.getJobCounts()).failed === 1)
    await Bun.sleep(80)
    expect(ranFail).toEqual(['boom'])
  })

  it('enforces rate limiting on same-ms bursts without recursing infinitely or mutating on isRateLimited()', async () => {
    const q = makeQueue<{ user: { id: number } }>('ratelimit', {
      limiter: { max: 2, duration: 200, keyPrefix: 'user.id' },
    })

    // Peek should NOT consume tokens
    expect((await q.isRateLimited(undefined, { user: { id: 0 } })).limited).toBe(false)
    expect((await q.isRateLimited(undefined, { user: { id: 0 } })).limited).toBe(false)
    expect((await q.isRateLimited(undefined, { user: { id: 0 } })).limited).toBe(false)

    // 2 immediate jobs for falsy key `0` succeed immediately; 3rd is delayed (no stack overflow!)
    const j1 = await q.add({ user: { id: 0 } })
    const j2 = await q.add({ user: { id: 0 } })
    const j3 = await q.add({ user: { id: 0 } })

    expect(j1.delay).toBe(0)
    expect(j2.delay).toBe(0)
    expect(j3.delay).toBeGreaterThan(0)
    expect((await q.isRateLimited(undefined, { user: { id: 0 } })).limited).toBe(true)

    // Different nested user.id has its own bucket
    expect((await q.isRateLimited(undefined, { user: { id: 42 } })).limited).toBe(false)
  })

  it('honors per-queue defaultJobOptions, timeout, removeOnComplete, deadLetter:{enabled:false}, and jobActive', async () => {
    const q = makeQueue<{ mode: string }>('opts', {
      defaultJobOptions: { attempts: 1, removeOnComplete: true },
    })

    const activeIds: string[] = []
    q.events.on('jobActive', id => activeIds.push(id))

    const okJob = await q.add({ mode: 'ok' })
    const slowJob = await q.add({ mode: 'slow' }, { timeout: 40, deadLetter: { enabled: false } })

    q.process(2, async (job) => {
      if (job.data.mode === 'slow') {
        await Bun.sleep(300)
      }
      return 'done'
    })

    await waitFor(async () => (await q.getJobCounts()).failed === 1 && (await q.getJob(okJob.id)) === null)
    expect(activeIds).toContain(okJob.id)
    expect(activeIds).toContain(slowJob.id)
    expect(await q.getJob(okJob.id)).toBeNull() // removedOnComplete: true!
    const failed = await q.getJob(slowJob.id)
    expect(failed?.failedReason).toContain('timed out')
    expect((await q.getDeadLetterJobs()).length).toBe(0) // deadLetter: { enabled: false } respected!
  })
})

describe('Multi-worker atomic claiming and client ownership', () => {
  it('guarantees every job executes exactly once across concurrent workers sharing a store', async () => {
    const store = new MemoryStore()
    const q1 = createQueue<{ id: number }>('shared', { store })
    const q2 = new Queue<{ id: number }>(q1.name, {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    openQueues.push(q2)

    const total = 25
    for (let i = 0; i < total; i++) {
      await q1.add({ id: i })
    }

    const seen: number[] = []
    const handler = async (job: { data: { id: number } }) => {
      await Bun.sleep(5)
      seen.push(job.data.id)
      return job.data.id
    }

    q1.process(4, handler)
    q2.process(4, handler)

    await waitFor(() => seen.length === total)
    await Bun.sleep(60)
    expect(seen.length).toBe(total)
    expect(new Set(seen).size).toBe(total)
  })

  it('does not close caller-provided RedisClient on Queue.close()', async () => {
    const store = new MemoryStore()
    const { MemoryRedisClient } = await import('../src')
    const externalClient = new MemoryRedisClient(store)
    const q = new Queue('ext', {
      redis: { client: externalClient as any },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    await q.add({ ok: true })
    await q.close()
    expect(externalClient.connected).toBe(true)
  })

  it('obliterate() removes all keys and refuses active jobs unless force: true', async () => {
    const q = createQueue<{ task: string }>('obliterate')
    await q.add({ task: 'waiting-1' })
    await q.add({ task: 'delayed-1' }, { delay: 60_000 })

    // Simulate an active job to verify safety guard (active is a Redis LIST)
    const activeJob = await q.add({ task: 'active-1' })
    await q.redisClient.send('RPUSH', [q.getKey('active'), activeJob.id])

    await expect(q.obliterate()).rejects.toThrow(/active/i)

    await q.obliterate({ force: true })
    const counts = await q.getJobCounts()
    expect(counts.waiting + counts.active + counts.delayed + counts.completed + counts.failed).toBe(0)
  })

  it('processJobWithLock() executes with distributed lock and returns handler result', async () => {
    const q = createQueue<{ n: number }>('lock-proc')
    const job = await q.add({ n: 21 })

    const res = await q.processJobWithLock(job.id, async (j) => {
      return j.data.n * 2
    })
    expect(res).toBe(42)

    expect(await q.processJobWithLock('nonexistent-id', async () => 'x')).toBeNull()
  })

  it('DeadLetterQueue republishAll() and pruneOlderThan() manage failed records cleanly', async () => {
    const q = createQueue<{ id: number }>('dlq-ops', {
      defaultDeadLetterOptions: { enabled: true },
    })
    const dlq = new DeadLetterQueue(q)

    const j1 = await q.add({ id: 1 }, { attempts: 1 })
    const j2 = await q.add({ id: 2 }, { attempts: 1 })
    await dlq.moveToDeadLetter(j1, 'fatal-1')
    await dlq.moveToDeadLetter(j2, 'fatal-2')
    expect(await dlq.count()).toBe(2)

    // Backdate j1's movedAt timestamp so pruneOlderThan(1000) removes only j1
    const dlqKey = `${q.keyPrefix}:dlq:${dlq.options.queueSuffix}:job:${j1.id}`
    await q.redisClient.send('HSET', [dlqKey, 'movedAt', String(Date.now() - 10_000)])

    const pruned = await dlq.pruneOlderThan(1000)
    expect(pruned).toBe(1)
    expect(await dlq.count()).toBe(1)

    const { republished, failed } = await dlq.republishAll({ resetRetries: true })
    expect(failed).toBe(0)
    expect(republished).toBe(1)
    expect(await dlq.count()).toBe(0)
  })

  it('CLI work --once drains a SQLite queue with a loaded handler module and exits cleanly', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bun-queue-cli-work-'))
    try {
      const dbPath = join(tempDir, 'work.sqlite')
      const jobModulePath = join(tempDir, 'cli-job.ts')
      const markerPath = join(tempDir, 'ran.txt')
      const srcIndex = resolve(import.meta.dir, '../src/index.ts')
      const cliEntry = resolve(import.meta.dir, '../bin/cli.ts')

      writeFileSync(jobModulePath, `
import { writeFileSync } from 'node:fs'
import { registerHandler } from '${srcIndex}'

registerHandler('cli:echo', async (payload: { msg: string }) => {
  writeFileSync('${markerPath}', payload.msg, 'utf8')
  return payload.msg
})
`, 'utf8')

      // Enqueue a handler job into SQLite directly
      const q = new Queue('cli-work-q', {
        driver: 'database',
        prefix: 'cli_work_test',
        database: { path: dbPath },
        logLevel: 'silent',
        stalledJobCheckInterval: 0,
      })
      await q.add({ type: 'handler', handlerName: 'cli:echo', args: [{ msg: 'worked-once' }] })
      await q.close()

      const res = Bun.spawnSync([
        'bun',
        cliEntry,
        'work',
        'cli-work-q',
        '--driver',
        'database',
        '--prefix',
        'cli_work_test',
        '--db',
        dbPath,
        '--jobs',
        jobModulePath,
        '--once',
        '--sleep',
        '20',
        '--log-level',
        'silent',
      ], { stdout: 'pipe', stderr: 'pipe', timeout: 10_000 })

      expect(res.exitCode).toBe(0)
      const ranText = await Bun.file(markerPath).text()
      expect(ranText).toBe('worked-once')
    }
    finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
