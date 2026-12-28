import type { Job } from '../src'
import { expect, it } from 'bun:test'
import { FlowProducer, Queue } from '../src'
import { reconcileDependencies } from '../src/dependencies'
import { describeBackends, waitFor } from './backends'

const RUN_ONCE = { attempts: 1 }

describeBackends('dependencies', ({ config, queue }) => {
  /** Finish the next job of a queue. */
  async function finish(q: Queue<any>, error?: string): Promise<void> {
    const before = await q.getJobCounts()
    q.process(1, async () => {
      if (error) throw new Error(error)
      return 'value'
    })
    await waitFor(async () => (await q.getJobCounts()).waiting < before.waiting && (await q.getJobCounts()).active === 0)
  }

  it('can finish and be removed before the jobs that need them are added', async () => {
    for (const removeOnComplete of [true, 0, 1]) {
      const q = queue(`gone-${removeOnComplete}`, { defaultJobOptions: { removeOnComplete, ...RUN_ONCE } })
      const parents = [await q.add('a'), await q.add('b')]
      q.process(1, async () => 'done')
      await waitFor(async () => (await q.getJobCounts()).waiting + (await q.getJobCounts()).active === 0)
      await q.pause()
      expect(await q.getJob(parents[0].id)).toBeNull()
      const child = await q.add('c', { dependsOn: parents.map(parent => parent.id) })
      expect(await child.getState()).toBe('waiting')
    }
  })

  it('still wait for a job that was never seen, until it is added and done', async () => {
    const q = queue('unknown')
    const child = await q.add('child', { dependsOn: 'later' })
    expect(await child.getState()).toBe('blocked')
    await q.add('parent', { jobId: 'later' })
    const order: string[] = []
    q.process(1, async job => void order.push(job.data))
    await waitFor(() => order.length === 2)
    expect(order).toEqual(['parent', 'child'])
  })

  it('work across queues', async () => {
    const [a, b] = [queue('cross-a'), queue('cross-b')]
    const parent = await a.add('parent', RUN_ONCE)
    const byQueue = await b.add('by queue', { dependsOn: { id: parent.id, queue: a }, priority: 3 })
    const byName = await b.add('by name', { dependsOn: [{ id: parent.id, queue: 'cross-a' }, { id: parent.id, queue: a }] })
    expect((await b.getJobCounts()).waiting).toBe(0)
    expect((await b.getJob(byName.id))!.opts.dependsOn).toEqual([{ id: parent.id, queue: 'cross-a', prefix: a.prefix }])
    await finish(a)
    expect((await b.getJobs('waiting')).map(job => job.data)).toEqual(['by queue', 'by name'])
    expect(await (await b.getJob(byQueue.id))!.getDependencyValues()).toEqual({ [parent.id]: 'value' })
    expect(await a.redisClient.send('EXISTS', [`${a.getJobKey(parent.id)}:dependents`])).toBe(0)
    // Another job of the same id is another job
    const twin = await b.add('twin', { jobId: 'twin' })
    const own = await b.add('own', { dependsOn: [twin.id, { id: parent.id, queue: a }] })
    expect(await own.getState()).toBe('blocked')
    await b.removeJob(own.id)
    expect(await b.redisClient.send('EXISTS', [`${b.getJobKey(twin.id)}:dependents`])).toBe(0)
  })

  it('keep a job in the "blocked" state', async () => {
    const q = queue('blocked')
    const parent = await q.add('parent')
    const children = await Promise.all([1, 2, 3].map(n => q.add(n, { dependsOn: parent.id })))
    const ids = children.map(child => child.id).sort()
    expect(await q.getJobCounts()).toMatchObject({ waiting: 1, blocked: 3 })
    expect((await q.getJobs('blocked', 0, 1)).map(job => job.id)).toEqual(ids.slice(0, 2))
    expect((await q.getJobs('blocked', 2)).map(job => job.id)).toEqual(ids.slice(2))
    expect(await q.clean(60_000, 'blocked')).toEqual([])
    expect((await q.clean(0, 'blocked')).sort()).toEqual(ids)
    expect(await q.getJobCounts()).toMatchObject({ waiting: 1, blocked: 0 })

    await q.add('again', { dependsOn: parent.id })
    await q.drain()
    expect(await q.getJobCounts()).toMatchObject({ waiting: 0, blocked: 0 })
  })

  it('refuse a queue on another server', async () => {
    await using other = new Queue('elsewhere', { driver: 'memory', memory: { store: new (await import('../src')).MemoryStore() }, logLevel: 'silent' })
    const job = await other.add('x')
    const q = queue('here')
    await expect(q.add('y', { dependsOn: { id: job.id, queue: other } })).rejects.toThrow(/different servers/)
    expect((await q.getJobCounts()).waiting).toBe(0)
  })

  it('fail the jobs that need them in the same way as any other failure', async () => {
    const [a, b] = [queue('fail-a'), queue('fail-b', { defaultDeadLetterOptions: { enabled: true, queueSuffix: '-dead' } })]
    const parent = await a.add('parent', RUN_ONCE)
    const dependsOn = { id: parent.id, queue: a }
    const fails = await b.add('fails', { dependsOn, onDependencyFail: 'fail', delay: 60_000 })
    const ignores = await b.add('ignores', { dependsOn, onDependencyFail: 'ignore' })
    const waits = await b.add('waits', { dependsOn })
    let broken = true
    a.process(1, async () => {
      if (broken) throw new Error('no luck')
    })
    await waitFor(async () => (await parent.getState()) === 'failed')
    const late = await b.add('late', { dependsOn, onDependencyFail: 'fail' })

    const ran: string[] = []
    const failed: string[] = []
    b.events.on('jobFailed', id => void failed.push(id))
    b.process(1, async job => void ran.push(job.data))
    await waitFor(async () => (await b.getDeadLetterQueue().getJobs()).length === 2)
    await waitFor(() => ran.length === 1)
    expect(ran).toEqual(['ignores'])
    expect(failed.sort()).toEqual([fails.id, late.id].sort())
    expect((await b.getJob(ignores.id))!.finishedOn).toBeDefined()
    expect(await waits.getState()).toBe('blocked')

    // The parent succeeds on another try
    broken = false
    await a.retryJob(parent.id)
    await waitFor(() => ran.includes('waits'))
  })

  it('are looked up again when their end went unnoticed', async () => {
    const q = queue('missed')
    const parent = await q.add('parent')
    const child = await q.add('child', { dependsOn: parent.id })
    // The process died right after finishing the parent
    await q.redisClient.send('DEL', [`${q.getJobKey(parent.id)}:dependents`])
    await finish(q)
    expect(await child.getState()).toBe('blocked')
    await reconcileDependencies(q)
    await waitFor(async () => (await child.getState()) === 'completed')
  })

  it('make flows work over several queues', async () => {
    const queues = { images: queue('images'), videos: queue('videos'), report: queue('report') }
    await using flows = new FlowProducer({ queues, queueConfig: config })
    const done = Promise.withResolvers<Record<string, any>>()
    queues.images.process(1, async (job: Job) => job.data * 2)
    queues.videos.process(1, async (job: Job) => job.data * 3)
    queues.report.process(1, async (job: Job) => {
      const values = await job.getChildrenValues<number>()
      done.resolve(values)
      return values
    })
    const flow = await flows.add({
      queueName: 'report',
      data: 'sum',
      children: [
        { queueName: 'images', data: 1, children: [{ queueName: 'videos', data: 5 }] },
        { queueName: 'videos', data: 2 },
      ],
    })
    const [image, video] = flow.children!
    expect(await done.promise).toEqual({ [image.job.id]: 2, [video.job.id]: 6 })
    const loaded = await flows.getFlow({ id: flow.job.id, queueName: 'report' })
    expect(loaded!.children!.map(child => child.job.queue.name)).toEqual(['images', 'videos'])
    expect(loaded!.children![0].children![0].job.data).toBe(5)
  })
})
