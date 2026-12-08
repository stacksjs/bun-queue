import { afterEach, describe, expect, it } from 'bun:test'
import {
  Bus,
  CircuitBreakerMiddleware,
  dispatchChain,
  FailureMiddleware,
  getConfig,
  getQueueManager,
  JobBase,
  JobMiddlewareStack,
  Logger,
  LoggingMiddleware,
  MemoryStore,
  Queue,
  QueueGroup,
  QueueManager,
  QueueWorker,
  RateLimitMiddleware,
  registerJob,
  resetConfig,
  setConfig,
  setQueueManager,
  SkipIfBatchCancelledMiddleware,
  SkipIfMiddleware,
  ThrottleMiddleware,
  ThrottlesExceptionsMiddleware,
  UniqueJobMiddleware,
} from '../src'
import { MemoryRedisClient } from '../src/drivers/memory-client'

afterEach(async () => {
  resetConfig()
  try {
    await getQueueManager().closeAll()
  }
  catch {
    // ignore
  }
})

describe('Middleware, Bus.batch, Config & Logger', () => {
  it('runs JobMiddlewareStack with Unique, SkipIf, Logging, CircuitBreaker, RateLimit, Throttle, ThrottlesExceptions, and Failure middleware', async () => {
    const client = new MemoryRedisClient()
    try {
      const logs: Array<{ job: string, status: string }> = []
      const logging = new LoggingMiddleware((entry) => { logs.push({ job: entry.job, status: entry.status }) })
      const unique = new UniqueJobMiddleware('uniq', 10)
      const skip = new SkipIfMiddleware((job: any) => Boolean(job.skipMe))
      let failureHookCalled = false
      const failure = new FailureMiddleware(() => { failureHookCalled = true })

      const fakeJob: any = {
        id: 'mw-1',
        name: 'SampleJob',
        data: { x: 1 },
        skipMe: false,
        uniqueId: () => 'sample-1',
        job: { id: 'mw-1', queue: { redisClient: client, prefix: 'queue' } },
        async handle() { return 'ok' },
      }

      const stack = new JobMiddlewareStack(fakeJob, [logging, unique, skip, failure])

      let runs = 0
      const res = await stack.execute(async () => {
        runs++
        return 'ok'
      })
      expect(res).toBe('ok')
      expect(runs).toBe(1)
      expect(logs.map(l => l.status)).toEqual(['start', 'completed'])

      // SkipIf bypasses handler cleanly
      fakeJob.skipMe = true
      const skipped = await stack.execute(async () => {
        runs++
        return 'should-not-run'
      })
      expect(skipped).toBeUndefined()
      expect(runs).toBe(1)

      // FailureMiddleware fires on error
      fakeJob.skipMe = false
      await expect(stack.execute(async () => { throw new Error('err-1') })).rejects.toThrow('err-1')
      expect(failureHookCalled).toBe(true)

      // CircuitBreakerMiddleware opens after failureThreshold failures
      const cb = new CircuitBreakerMiddleware('payments-api', 2, 60, 60)
      const cbStack = new JobMiddlewareStack(fakeJob, [cb])
      await expect(cbStack.execute(async () => { throw new Error('boom-1') })).rejects.toThrow('boom-1')
      await expect(cbStack.execute(async () => { throw new Error('boom-2') })).rejects.toThrow('boom-2')
      let thirdExecuted = false
      await expect(cbStack.execute(async () => { thirdExecuted = true; return 'nope' })).rejects.toThrow(/circuit/i)
      expect(thirdExecuted).toBe(false)

      // RateLimitMiddleware with dontRelease fails without releaseAfterSeconds on excess
      const rl = new RateLimitMiddleware('test-rl', 1, 60).dontRelease()
      let rlRuns = 0
      await rl.handle(fakeJob, async () => { rlRuns++ })
      await expect(rl.handle(fakeJob, async () => { rlRuns++ })).rejects.toThrow(/Rate limit exceeded/i)
      expect(rlRuns).toBe(1)

      // ThrottleMiddleware & ThrottlesExceptionsMiddleware
      const throttle = new ThrottleMiddleware(1, 60, 'throt-test')
      let tRuns = 0
      await throttle.handle(fakeJob, async () => { tRuns++ })
      expect(tRuns).toBe(1)

      const te = new ThrottlesExceptionsMiddleware(2, 60)
      await expect(te.handle(fakeJob, async () => { throw new Error('upstream 503') })).rejects.toThrow('upstream 503')
    }
    finally {
      client.close()
    }
  })

  it('executes Bus.batch() with onSuccess/onFinally (no JS Thenable), findBatch, cancelBatch, and SkipIfBatchCancelledMiddleware', async () => {
    const store = new MemoryStore()
    const manager = getQueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', memory: { store }, logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })

    const executed: string[] = []
    class BatchItemJob extends JobBase<[], string> {
      label: string
      override middleware = [new SkipIfBatchCancelledMiddleware()]

      constructor(label = '') {
        super()
        this.label = label
      }

      async handle(): Promise<string> {
        executed.push(this.label)
        return `done:${this.label}`
      }
    }
    registerJob(BatchItemJob, 'BatchItemJob')

    let succeeded = false
    let finallyCalled = false

    const pending = Bus.batch('test-batch')
      .add(new BatchItemJob('a'))
      .add(new BatchItemJob('b'))
      .onConnection('memory')
      .onSuccess(() => { succeeded = true })
      .onFinally(() => { finallyCalled = true })

    // PendingBatch must NOT be a JS Thenable (`.then()` would hijack `await`)
    expect((pending as any).then).toBeUndefined()

    const batch = await pending.dispatch()

    const found = await Bus.findBatch(batch.id, 'default', 'memory')
    expect(found).not.toBeNull()
    expect(found!.name).toBe('test-batch')

    const worker = new QueueWorker(manager, {
      connection: 'memory',
      queue: ['default'],
      stopWhenEmpty: true,
      sleep: 5,
      concurrency: 2,
    })
    await worker.work()
    await worker.close()

    expect(executed.sort()).toEqual(['a', 'b'])
    expect(succeeded).toBe(true)
    expect(finallyCalled).toBe(true)

    // Verify cancelBatch marks a batch cancelled cross-process
    const batch2 = await Bus.batch('cancel-batch').add(new BatchItemJob('c')).onConnection('memory').dispatch()
    const cancelled = await Bus.cancelBatch(batch2.id, 'default', 'memory')
    expect(cancelled).toBe(true)
    const reloaded2 = await Bus.findBatch(batch2.id, 'default', 'memory')
    expect(reloaded2!.cancelled()).toBe(true)
  })

  it('preserves setConfig() overrides across getConfig() and respects verbose:false with silent logLevel', async () => {
    await setConfig({ verbose: false, logLevel: 'silent', prefix: 'custom-prefix' })
    const cfg = await getConfig()
    expect(cfg.prefix).toBe('custom-prefix')
    expect(cfg.logLevel).toBe('silent')

    const logger = new Logger('test')
    logger.setLevel('silent')
    expect(logger).toBeDefined()
  })

  it('tracks Bus.batch() outcomes atomically across separate Queue instances and enforces withConcurrency(n)', async () => {
    const store = new MemoryStore()
    const managerA = new QueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', memory: { store }, logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })
    setQueueManager(managerA)

    let activeCount = 0
    let peakActive = 0
    const completedItems: string[] = []

    class ConcurrencyJob extends JobBase {
      tag: string
      shouldFail: boolean
      constructor(tag = '', shouldFail = false) {
        super()
        this.tag = tag
        this.shouldFail = shouldFail
      }

      async handle(): Promise<void> {
        activeCount += 1
        if (activeCount > peakActive) peakActive = activeCount
        await Bun.sleep(20)
        activeCount -= 1
        if (this.shouldFail) throw new Error(`boom-${this.tag}`)
        completedItems.push(this.tag)
      }
    }
    registerJob(ConcurrencyJob)

    const pending = Bus.batch('conc-batch')
      .add([
        new ConcurrencyJob('j1'),
        new ConcurrencyJob('j2'),
        new ConcurrencyJob('j3'),
        new ConcurrencyJob('j4'),
        new ConcurrencyJob('j5'),
      ])
      .withConcurrency(2)
      .onConnection('memory')
      .onQueue('batch-q')

    const dispatched = await pending.dispatch()
    // Re-dispatching the same PendingBatch must throw
    await expect(pending.dispatch()).rejects.toThrow(/already been dispatched/i)

    // Initially only 2 jobs should be enqueued on batch-q (the other 3 sit in pending-queue)
    const primaryQ = managerA.connection('memory').queue('batch-q')
    expect((await primaryQ.getJobCounts()).waiting).toBe(2)

    // Process from a COMPLETELY SEPARATE QueueManager instance sharing only `store` (cross-process simulation)
    const managerB = new QueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', memory: { store }, logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })
    setQueueManager(managerB)

    const worker = new QueueWorker(managerB, {
      connection: 'memory',
      queue: ['batch-q'],
      stopWhenEmpty: true,
      sleep: 5,
      concurrency: 4,
    })
    await worker.work()
    await worker.close()

    expect(completedItems.sort()).toEqual(['j1', 'j2', 'j3', 'j4', 'j5'])
    expect(peakActive).toBeLessThanOrEqual(2)

    // Cross-process findBatch must reflect finishedAt, processedJobs=5, failedJobs=0, and persisted options!
    const found = await Bus.findBatch(dispatched.id, 'batch-q', 'memory')
    expect(found).not.toBeNull()
    expect(found!.processedJobs).toBe(5)
    expect(found!.pendingJobs).toBe(0)
    expect(found!.finished()).toBe(true)
    expect(found!.options.concurrency).toBe(2)

    await managerA.closeAll()
    await managerB.closeAll()
  })

  it('allows re-dispatching ShouldBeUnique jobs after completion without permanent jobId deadlock', async () => {
    const store = new MemoryStore()
    const q = new Queue('unique-q', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })

    let runs = 0
    class UniqueReportJob extends JobBase {
      uniqueFor = 60
      uniqueId(): string {
        return 'daily-report'
      }

      async handle(): Promise<string> {
        runs += 1
        return `run-${runs}`
      }
    }
    registerJob(UniqueReportJob)

    try {
      const first = await q.dispatchJob(new UniqueReportJob())
      const dup = await q.dispatchJob(new UniqueReportJob())
      expect(dup.id).toBe(first.id)
      expect((await q.getJobCounts()).waiting).toBe(1)

      q.processJobs(1)
      await first.waitUntilFinished(2000)
      expect(runs).toBe(1)

      // After first completes, dispatching the same uniqueId MUST succeed with a fresh job!
      const second = await q.dispatchJob(new UniqueReportJob())
      expect(second.id).not.toBe(first.id)
      await second.waitUntilFinished(2000)
      expect(runs).toBe(2)
    }
    finally {
      await q.close()
    }
  })

  it('QueueGroup reserves concurrency permits BEFORE popping jobs into active', async () => {
    const store = new MemoryStore()
    const q = new Queue<{ n: number }>('grp-preclaim', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    const group = new QueueGroup('queue', q.redisClient)

    try {
      await group.addQueue(q, { name: 'limited', maxConcurrency: 1, limit: 100 })
      await q.add({ n: 1 })
      await q.add({ n: 2 })
      await q.add({ n: 3 })

      let activeDuringFirst = -1
      let waitingDuringFirst = -1
      let done = 0

      await group.processGroup('limited', async (job) => {
        if (job.data.n === 1) {
          await Bun.sleep(25)
          const counts = await q.getJobCounts()
          activeDuringFirst = counts.active
          waitingDuringFirst = counts.waiting
        }
        done += 1
        return job.data.n
      })

      const deadline = Date.now() + 2000
      while (done < 3 && Date.now() < deadline) {
        await Bun.sleep(10)
      }
      expect(done).toBe(3)
      // At maxConcurrency: 1, ONLY 1 job may be in active while others wait in `waiting`
      expect(activeDuringFirst).toBe(1)
      expect(waitingDuringFirst).toBe(2)
    }
    finally {
      await group.closeAll()
      await q.close()
    }
  })

  it('dispatchChain() cascades failures on single-queue chains and executes cross-queue chains sequentially', async () => {
    const store = new MemoryStore()
    const manager = new QueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', memory: { store }, logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })
    setQueueManager(manager)

    const order: string[] = []
    class StepJob extends JobBase {
      label: string
      failStep: boolean
      constructor(label = '', qName = 'q1', failStep = false) {
        super()
        this.label = label
        this.queue = qName
        this.failStep = failStep
        this.tries = 1
      }

      async handle(): Promise<string> {
        if (this.failStep) throw new Error(`failed-${this.label}`)
        order.push(this.label)
        return this.label
      }
    }
    registerJob(StepJob)

    // 1. Cross-queue chain: q1 -> q2 strictly sequential
    await dispatchChain([
      new StepJob('step1', 'q-alpha'),
      new StepJob('step2', 'q-beta'),
    ])
    const qAlpha = manager.connection('memory').queue('q-alpha')
    const qBeta = manager.connection('memory').queue('q-beta')
    // step2 MUST NOT be on q-beta yet while step1 hasn't completed!
    expect((await qAlpha.getJobCounts()).waiting).toBe(1)
    expect((await qBeta.getJobCounts()).waiting).toBe(0)

    const worker = new QueueWorker(manager, {
      connection: 'memory',
      queue: ['q-alpha', 'q-beta'],
      stopWhenEmpty: true,
      sleep: 5,
      concurrency: 2,
    })
    await worker.work()
    await worker.close()
    expect(order).toEqual(['step1', 'step2'])

    // 2. Single-queue chain: step1 failure cascades to fail step2 (not stranded in dependency-wait!)
    const chained = await dispatchChain([
      new StepJob('fail-1', 'q-fail', true),
      new StepJob('downstream-2', 'q-fail', false),
    ])
    const worker2 = new QueueWorker(manager, {
      connection: 'memory',
      queue: ['q-fail'],
      stopWhenEmpty: true,
      sleep: 5,
      concurrency: 1,
    })
    await worker2.work()
    await worker2.close()

    expect(await chained[1].getState()).toBe('failed')
    await manager.closeAll()
  })
})
