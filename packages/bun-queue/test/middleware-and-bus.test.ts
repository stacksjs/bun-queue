import { afterEach, describe, expect, it } from 'bun:test'
import {
  Bus,
  CircuitBreakerMiddleware,
  FailureMiddleware,
  getConfig,
  getQueueManager,
  JobBase,
  JobMiddlewareStack,
  Logger,
  LoggingMiddleware,
  MemoryStore,
  QueueWorker,
  RateLimitMiddleware,
  registerJob,
  resetConfig,
  setConfig,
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
})
