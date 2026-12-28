import type { Queue } from '../src'
import { expect, it, setSystemTime } from 'bun:test'
import { PriorityQueue } from '../src'
import { claimJobs } from '../src/job-execution'
import { describeBackends } from './backends'

async function claimAll(queue: Queue<any>): Promise<string[]> {
  const { ids } = await claimJobs(queue, 100)
  return Promise.all(ids.map(async id => (await queue.getJob(id))!.data))
}

describeBackends('priority', ({ queue }) => {
  it('counts a job without a priority as priority 0', async () => {
    const q = queue('order')
    await q.add('later', { priority: -10 })
    await q.add('a')
    await q.add('b', { priority: 0 })
    await q.add('c')
    await q.add('first', { priority: 1 })
    const order = ['first', 'a', 'b', 'c', 'later']
    expect((await q.getJobs('waiting')).map(job => job.data)).toEqual(order)
    expect((await q.getJobs('waiting', 1, 3)).map(job => job.data)).toEqual(['a', 'b', 'c'])
    expect((await q.getJobs('waiting', 3, 4)).map(job => job.data)).toEqual(['c', 'later'])
    expect((await q.getJobs('waiting', -2)).map(job => job.data)).toEqual(['c', 'later'])
    expect(await claimAll(q)).toEqual(order)
  })

  it('keeps jobs of one priority in order whatever the clocks of their producers say', async () => {
    const q = queue('clocks')
    await q.ensureReady()
    try {
      setSystemTime(new Date('2026-03-01T23:59:59.900Z'))
      await q.add('before midnight', { priority: 5 })
      setSystemTime(new Date('2026-03-02T00:00:00.100Z'))
      await q.add('after midnight', { priority: 5 })
      setSystemTime(new Date('2026-03-01T12:00:00Z'))
      await q.add('clock behind', { priority: 5 })
    }
    finally {
      setSystemTime()
    }
    expect(await claimAll(q)).toEqual(['before midnight', 'after midnight', 'clock behind'])
  })

  it('survives a pause that outlasts the delay', async () => {
    const q = queue('paused')
    const high = await q.add('high', { priority: 5, delay: 20 })
    const long = await q.add('long', { priority: 5, delay: 60_000 })
    expect(await q.bulkPause([high.id, long.id])).toBe(2)
    expect(await q.redisClient.send('EXISTS', [q.getKey('delayed-priorities')])).toBe(0)
    await q.add('normal')
    await Bun.sleep(30)
    expect(await q.bulkResume([high.id, long.id])).toBe(2)
    expect(await claimAll(q)).toEqual(['high', 'normal'])
    expect(await q.redisClient.send('HGET', [q.getKey('delayed-priorities'), long.id])).toBe('5')
  })

  it('takes over delayed jobs of an older version, which stored their score', async () => {
    const q = queue('upgrade')
    const old = await q.add('old', { priority: 3, delay: 1 })
    await q.redisClient.send('HSET', [q.getKey('delayed-priorities'), old.id, String((1_000_000 - 3) * 1_000_000_000 + 7)])
    await q.add('low', { priority: 2 })
    await Bun.sleep(5)
    expect(await claimAll(q)).toEqual(['old', 'low'])
  })
})

describeBackends('PriorityQueue.updateJobPriority', ({ config }) => {
  it('changes jobs that wait, are delayed or depend on others', async () => {
    const pq = new PriorityQueue<string>('levels', {}, config)
    try {
      const plain = await pq.add('plain')
      const delayed = await pq.add('delayed', { delay: 20 })
      const parent = await pq.add('parent', { priority: 2 })
      const child = await pq.add('child', { dependsOn: parent.id })
      expect(await pq.getPriorityCounts()).toMatchObject({ 0: 1, 2: 1 })
      for (const [job, priority] of [[plain, 4], [delayed, 6], [child, 7]] as const) {
        expect(await pq.updateJobPriority(job.id, priority)).toBe(true)
        expect((await pq.getJob(job.id))!.opts.priority).toBe(priority)
      }
      await Bun.sleep(30)
      const order: string[] = []
      const done = Promise.withResolvers<void>()
      pq.process(1, async (job) => {
        order.push(job.data)
        if (order.length === 4) done.resolve()
      })
      await done.promise
      expect(order).toEqual(['delayed', 'plain', 'parent', 'child'])
      expect(await pq.updateJobPriority(plain.id, 1)).toBe(false)
    }
    finally {
      await pq.close()
    }
  })
})
