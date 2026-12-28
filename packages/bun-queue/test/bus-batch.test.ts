import type { BusBatch, QueueManagerConfig } from '../src'
import { afterEach, expect, it } from 'bun:test'
import { batch, Bus, dispatchChain, getQueueManager, JobBase, listBusBatches, Queue, QueueManager, registerJob, setQueueManager } from '../src'
import { addDueBatchJobs } from '../src/jobs/batch-store'
import { describeBackends, waitFor } from './backends'

const ran: string[] = []

class Step extends JobBase {
  label: string
  fails: boolean
  override tries = 1

  constructor(label = '', fails = false) {
    super()
    this.label = label
    this.fails = fails
  }

  override uniqueId(): string {
    return this.label
  }

  async handle(): Promise<void> {
    ran.push(this.label)
    if (this.fails) throw new Error(`${this.label} failed`)
  }
}
registerJob(Step, 'Step')

const previous = getQueueManager()
afterEach(() => {
  ran.length = 0
  setQueueManager(previous)
})

describeBackends('Bus.batch()', ({ config, queue }) => {
  /** A manager as another process would have it, with only the storage in common. */
  function manager(): QueueManager {
    return new QueueManager({ default: 'main', connections: { main: config } } as QueueManagerConfig)
  }

  function follow(pending: ReturnType<typeof batch>): string[] {
    const log: string[] = []
    pending
      .progress(b => void log.push(`progress ${b.processedJobs}`))
      .onSuccess(() => void log.push('success'))
      .onFailure((_, error) => void log.push(error.message))
      .onFinally(() => void log.push('finally'))
    return log
  }

  it('runs its callbacks when the jobs ran in another process', async () => {
    const dispatcher = manager()
    setQueueManager(dispatcher)
    const pending = Bus.batch([new Step('a'), new Step('b', true)]).allowFailures().onQueue('remote')
    const log = follow(pending)
    const record = await pending.dispatch()

    await using worker = manager()
    worker.queue('remote').processJobs(1)
    await waitFor(() => log.includes('finally'))
    expect(log).toContain('b failed')
    expect(log.slice(-2)).toEqual(['success', 'finally'])
    expect(record.finished()).toBe(true)
    expect(record.failedJobs).toBe(1)
    await dispatcher.close()
  })

  it('does not take a finished job of the same unique id for its own', async () => {
    await using main = manager()
    setQueueManager(main)
    main.queue('unique').processJobs(1)
    for (let i = 1; i <= 2; i++) {
      const record = await batch([new Step('same'), new Step('same')]).onQueue('unique').dispatch()
      expect(record.totalJobs).toBe(1)
      await waitFor(() => record.finished())
      expect(ran.length).toBe(i)
    }
    for (let i = 1; i <= 2; i++) {
      const jobs = await dispatchChain([new Step('one').onQueue('unique'), new Step('two').onQueue('unique')])
      await waitFor(async () => (await main.queue('unique').getJob(jobs[1].id))!.finishedOn !== undefined)
      expect(ran.length).toBe(2 + i * 2)
    }
  })

  it('adds held back jobs again if that failed the first time', async () => {
    await using main = manager()
    setQueueManager(main)
    const home = main.queue('waves')
    const record = await batch(['1', '2', '3', '4'].map(label => new Step(label))).withConcurrency(1).onQueue('waves').dispatch()
    expect((await home.getJobCounts()).waiting).toBe(1)

    // The process that runs the first job cannot add the second
    const add = Queue.prototype.add
    Queue.prototype.add = () => Promise.reject(new Error('full'))
    try {
      const [job] = await home.getJobs('waiting')
      await job.moveToCompleted(null)
    }
    finally {
      Queue.prototype.add = add
    }
    await addDueBatchJobs(home)
    await addDueBatchJobs(home)
    expect((await home.getJobCounts()).waiting).toBe(1)
    expect(await home.redisClient.send('SCARD', [`${home.keyPrefix}:bus-due`])).toBe(0)

    home.processJobs(1)
    await waitFor(() => record.finished())
    expect(ran).toEqual(['2', '3', '4'])
  })

  it('counts removed jobs, stops at too many failures and can be cancelled', async () => {
    await using main = manager()
    setQueueManager(main)
    const home = main.queue('ends')

    const removed = batch([new Step('x'), new Step('y')]).allowFailures().onQueue('ends')
    const removedLog = follow(removed)
    const first = await removed.dispatch()
    await home.drain()
    await waitFor(() => first.finished())
    await waitFor(() => removedLog.includes('finally'))
    expect(removedLog.filter(line => line.endsWith('was removed')).length).toBe(2)

    const failing = batch([new Step('f1', true), new Step('f2', true), new Step('f3')]).allowFailures(1).withConcurrency(1).onQueue('ends')
    const failingLog = follow(failing)
    const second = await failing.dispatch()
    home.processJobs(1)
    await waitFor(() => failingLog.includes('finally'))
    expect(failingLog).toEqual(['f1 failed', 'f2 failed', 'finally'])
    expect(second.cancelled()).toBe(true)
    expect(ran).toEqual(['f1', 'f2'])

    const stopped = batch([new Step('s1'), new Step('s2')]).withConcurrency(1).onQueue('elsewhere')
    const stoppedLog = follow(stopped)
    const third = await stopped.dispatch()
    expect(await Bus.cancelBatch(third.id, 'elsewhere')).toBe(true)
    await waitFor(() => stoppedLog.includes('finally'))
    expect(stoppedLog).toEqual(['finally'])
  })

  it('leaves nothing behind that does not expire', async () => {
    await using main = manager()
    setQueueManager(main)
    const home = main.queue('expiry')
    const record = await batch([new Step('a', true), new Step('b')]).allowFailures().onQueue('expiry').dispatch()
    home.processJobs(1)
    await waitFor(() => record.finished())
    expect((await record.getJobs()).map(job => job.data.payload.label)).toEqual(['a', 'b'])
    for (const suffix of ['', ':failed', ':jobs', ':recorded']) {
      expect(await home.redisClient.send('PTTL', [`${home.keyPrefix}:bus-batch:${record.id}${suffix}`])).toBeGreaterThan(0)
    }
    expect((await listBusBatches(home)).map(b => b.id)).toEqual([record.id])
    await home.redisClient.send('DEL', [`${home.keyPrefix}:bus-batch:${record.id}`])
    expect(await listBusBatches(home)).toEqual([])
    expect(await home.redisClient.send('SCARD', [`${home.keyPrefix}:bus-batches`])).toBe(0)
  })

  it('can spread over queues', async () => {
    await using main = manager()
    setQueueManager(main)
    let done: BusBatch | undefined
    await batch([new Step('a').onQueue('left'), new Step('b').onQueue('right'), new Step('c').onQueue('left')])
      .withConcurrency(1)
      .onSuccess(b => void (done = b))
      .dispatch()
    main.queue('left').processJobs(1)
    main.queue('right').processJobs(1)
    await waitFor(() => done !== undefined)
    expect(ran).toEqual(['a', 'b', 'c'])
    expect(queue('left').keyPrefix).toBe(main.queue('left').keyPrefix)
  })
})
