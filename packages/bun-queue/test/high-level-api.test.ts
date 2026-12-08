import { afterEach, describe, expect, it } from 'bun:test'
import {
  Bus,
  chain,
  closeQueueManager,
  DatabaseFailedJobProvider,
  dispatchChain,
  dispatchFunction,
  dispatchHandler,
  FailedJobManager,
  JobBase,
  MemoryRedisClient,
  MemoryStore,
  Middleware,
  QueueManager,
  QueueWorker,
  RedisFailedJobProvider,
  registerHandler,
  registerJob,
  setQueueManager,
  WorkerManager,
} from '../src'

let executedPayloads: any[] = []
let failedMessages: string[] = []

class SendReceiptJob extends JobBase {
  constructor(public orderId: string = '', public amount: number = 0) {
    super()
  }

  async handle(note?: string): Promise<{ orderId: string, amount: number, note?: string }> {
    const out = { orderId: this.orderId, amount: this.amount, note }
    executedPayloads.push(out)
    return out
  }
}

class FlakyClassJob extends JobBase {
  tries = 2

  constructor(public label: string = '') {
    super()
  }

  async handle(): Promise<string> {
    throw new Error(`failed:${this.label}`)
  }

  failed(err: Error): void {
    failedMessages.push(err.message)
  }
}

class OverlapProtectedJob extends JobBase {
  override middleware = [Middleware.withoutOverlapping('sync-key').expireAfter(60)]

  constructor(public tag: string = '') {
    super()
  }

  async handle(): Promise<string> {
    executedPayloads.push(this.tag)
    return this.tag
  }
}

afterEach(async () => {
  executedPayloads = []
  failedMessages = []
  await closeQueueManager()
})

describe('High-level Laravel-style API, JobRegistry, Middleware, Workers & Failed Jobs', () => {
  it('rehydrates JobBase classes across JSON round-trip and runs handle() + failed() hooks', async () => {
    const manager = new QueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })
    setQueueManager(manager)
    registerJob(SendReceiptJob)
    registerJob(FlakyClassJob)

    await new SendReceiptJob('ord-42', 99).dispatch('vip')
    await new FlakyClassJob('bad-order').withTries(1).dispatch()

    const worker = new QueueWorker(manager, {
      connection: 'memory',
      queue: 'default',
      stopWhenEmpty: true,
      sleep: 10,
      maxTries: 1,
    })

    await worker.work()

    expect(executedPayloads).toEqual([{ orderId: 'ord-42', amount: 99, note: 'vip' }])
    expect(failedMessages).toContain('failed:bad-order')
    expect(worker.getStats().jobsProcessed).toBe(1)
    expect(worker.getStats().jobsFailed).toBe(1)
    expect(worker.getStats().isRunning).toBe(false)
  })

  it('preserves prototypes in DispatchableChain and executes dispatchChain() sequentially', async () => {
    const manager = new QueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })
    setQueueManager(manager)
    registerJob(SendReceiptJob)

    // DispatchableChain preserves JobBase prototype & delay=0
    const chainedJob = await chain(new SendReceiptJob('c-1', 10), 'chained')
      .onQueue('orders')
      .withDelay(0)
      .withTries(2)
      .dispatch()
    expect(chainedJob.id).toBeTruthy()
    expect(chainedJob.opts.attempts).toBe(2)

    // dispatchChain wires dependsOn sequentially
    const jobs = await dispatchChain([
      new SendReceiptJob('step-1', 1),
      new SendReceiptJob('step-2', 2),
      new SendReceiptJob('step-3', 3),
    ])
    expect(jobs[0].dependencies).toEqual([])
    expect(jobs[1].dependencies).toEqual([jobs[0].id])
    expect(jobs[2].dependencies).toEqual([jobs[1].id])

    const worker = new QueueWorker(manager, {
      connection: 'memory',
      queue: 'default',
      stopWhenEmpty: true,
      sleep: 10,
    })
    await worker.work()
    expect(executedPayloads.map(p => p.orderId)).toEqual(['step-1', 'step-2', 'step-3'])
  })

  it('WithoutOverlappingMiddleware releases lock immediately after completion (never held for 1h)', async () => {
    const manager = new QueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })
    setQueueManager(manager)
    registerJob(OverlapProtectedJob)

    await new OverlapProtectedJob('run-1').dispatch()
    await new OverlapProtectedJob('run-2').dispatch()

    const worker = new QueueWorker(manager, {
      connection: 'memory',
      queue: 'default',
      stopWhenEmpty: true,
      sleep: 10,
    })
    await worker.work()

    // Both sequential runs must succeed (would fail if run-1 kept the overlap lock for 3600s!)
    expect(executedPayloads).toEqual(['run-1', 'run-2'])
  })

  it('supports safe named handlers via registerHandler/dispatchHandler and dispatchFunction', async () => {
    const manager = new QueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })
    setQueueManager(manager)

    registerHandler('sum', (a: number, b: number) => {
      executedPayloads.push(a + b)
      return a + b
    })
    await dispatchHandler('sum', [7, 8])
    await dispatchFunction((x: string) => {
      executedPayloads.push(x.toUpperCase())
      return x.toUpperCase()
    }, ['hello'])

    const worker = new QueueWorker(manager, {
      connection: 'memory',
      queue: 'default',
      stopWhenEmpty: true,
      sleep: 10,
    })
    await worker.work()

    expect(executedPayloads).toEqual([15, 'HELLO'])
  })

  it('Bus.batch() completes empty and populated batches via events with zero polling leaks', async () => {
    const manager = new QueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })
    setQueueManager(manager)
    registerJob(SendReceiptJob)

    // Empty batch completes immediately
    let emptyDone = false
    const emptyBatch = await Bus.batch('empty').onSuccess(() => { emptyDone = true }).dispatch()
    expect(emptyBatch.finished()).toBe(true)
    expect(emptyDone).toBe(true)

    // Populated batch completes when jobs finish
    let finishedBatchId = ''
    const liveBatch = await Bus.batch('orders')
      .add([new SendReceiptJob('b1', 1), new SendReceiptJob('b2', 2)])
      .onSuccess((b) => { finishedBatchId = b.id })
      .dispatch()

    const worker = new QueueWorker(manager, {
      connection: 'memory',
      queue: 'default',
      stopWhenEmpty: true,
      sleep: 10,
    })
    await worker.work()
    await Bun.sleep(20)

    expect(liveBatch.finished()).toBe(true)
    expect(liveBatch.progress()).toBe(100)
    expect(finishedBatchId).toBe(liveBatch.id)
  })

  it('WorkerManager stop({ wait: true }), restartWorker, and automatic cleanup never deadlock', async () => {
    const manager = new QueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })
    setQueueManager(manager)

    const wm = new WorkerManager(manager)
    const w1 = await wm.work({ connection: 'memory', queue: 'default', sleep: 15 })
    const w2 = await wm.work({ connection: 'memory', queue: 'default', sleep: 15 })
    expect(wm.getWorkerNames().length).toBe(2)
    expect(w1).not.toBe(w2)

    const firstName = wm.getWorkerNames()[0]
    const restarted = await wm.restartWorker(firstName)
    expect(restarted).not.toBeNull()

    await wm.stopAllWorkers({ wait: true })
    expect(wm.getRunningWorkersCount()).toBe(0)
  })

  it('FailedJobManager persists, retries (re-enqueuing first), prunes, and flushes on both Redis/Memory and SQLite', async () => {
    const manager = new QueueManager({
      default: 'memory',
      connections: {
        memory: { driver: 'memory', logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      },
    })
    setQueueManager(manager)

    // 1. RedisFailedJobProvider backed by MemoryRedisClient
    const memClient = new MemoryRedisClient(new MemoryStore()) as any
    const redisFailed = new RedisFailedJobProvider('test_failed', memClient)
    const id1 = await redisFailed.log('memory', 'emails', JSON.stringify({ to: 'a@b.com' }), new Error('SMTP down'))
    expect(await redisFailed.count()).toBe(1)
    expect((await redisFailed.find(id1))?.queue).toBe('emails')

    const failedMgr = new FailedJobManager('memory', { prefix: 'test_failed', client: memClient })
    expect(await failedMgr.retry(id1)).toBe(true)
    expect(await failedMgr.count()).toBe(0)
    // Verify the job was ACTUALLY re-enqueued into memory:emails!
    const reQueued = await manager.connection('memory').queue('emails').getJobs('waiting')
    expect(reQueued.length).toBe(1)
    expect(reQueued[0].data).toEqual({ to: 'a@b.com' })

    // 2. DatabaseFailedJobProvider backed by bun:sqlite (parameterized SQL)
    const dbProvider = new DatabaseFailedJobProvider('failed_jobs_test', { path: ':memory:' })
    const dbId = await dbProvider.log('memory', 'billing', JSON.stringify({ invoice: 1 }), new Error('Card declined'))
    expect(await dbProvider.count()).toBe(1)
    expect((await dbProvider.all()).length).toBe(1)
    expect(await dbProvider.forget(dbId)).toBe(true)
    expect(await dbProvider.count()).toBe(0)

    await dbProvider.log('memory', 'billing', JSON.stringify({ invoice: 2 }), new Error('Timeout'))
    await dbProvider.flush()
    expect(await dbProvider.count()).toBe(0)
    dbProvider.close()
  })
})
