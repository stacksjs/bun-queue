import type { QueueConfig } from '@stacksjs/bun-queue'
import { afterEach, describe, expect, it } from 'bun:test'
import { MemoryStore, Queue } from '@stacksjs/bun-queue'
import { fetchDlqJobsWithTotal, fetchJobsWithTotal, fetchQueueMetrics } from '../src/api'
import { dashboardRequestHandlers, relayQueueEvents } from '../src/serve-dashboard'

const openQueues: Queue<any>[] = []

afterEach(async () => {
  await Promise.all(openQueues.splice(0).map(q => q.close()))
})

function createQueue(name: string, options: QueueConfig = {}): Queue<any> {
  const queue = new Queue<any>(name, {
    driver: 'memory',
    memory: { store: new MemoryStore() },
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    ...options,
  })
  openQueues.push(queue)
  return queue
}

function post(queue: Queue<any>, action: string, body?: unknown): Promise<Response> {
  const { onRequest } = dashboardRequestHandlers({ queues: [queue] })
  return onRequest(new Request(`http://localhost:4400/api/queues/${queue.name}/${action}`, {
    method: 'POST',
    headers: { 'Origin': 'http://localhost:4400', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })) as Promise<Response>
}

/** A queue holding a waiting, a completed and a dead-lettered job, and a schedule. */
async function createBusyQueue(): Promise<Queue<any>> {
  const queue = createQueue('busy')
  const dead = await queue.add({ dead: true })
  await queue.moveToDeadLetter(dead.id, 'broken')
  const done = await queue.add({ done: true })
  await done.moveToCompleted('ok')
  await queue.add({ waiting: true })
  await queue.scheduleCron({ cronExpression: '0 0 1 1 *', data: {} })
  return queue
}

describe('emptying and deleting a queue', () => {
  it('empties only the pending jobs', async () => {
    const queue = await createBusyQueue()
    const events: string[] = []
    relayQueueEvents({ broadcast: (_channel, event) => { events.push(event) } }, [queue])

    expect((await post(queue, 'empty')).status).toBe(200)

    const counts = await queue.getJobCounts()
    expect(counts.waiting).toBe(0)
    expect(counts.completed).toBe(1)
    expect(await queue.getDeadLetterQueue().count()).toBe(1)
    expect((await queue.getCronScheduler().listSchedules()).length).toBe(1)
    // The schedule still has its next run
    expect(counts.delayed).toBe(1)
    expect(events).toContain('queue.drained')
  })

  it('deletes everything only when the name is confirmed and nothing runs', async () => {
    const queue = await createBusyQueue()
    const events: string[] = []
    relayQueueEvents({ broadcast: (_channel, event) => { events.push(event) } }, [queue])

    expect((await post(queue, 'obliterate', {})).status).toBe(400)
    expect((await post(queue, 'obliterate', { confirm: 'other' })).status).toBe(400)
    expect(await queue.getDeadLetterQueue().count()).toBe(1)

    const finish = Promise.withResolvers<void>()
    queue.process(1, () => finish.promise)
    while ((await queue.getJobCounts()).active === 0) await Bun.sleep(5)
    expect((await post(queue, 'obliterate', { confirm: 'busy' })).status).toBe(409)
    finish.resolve()
    while ((await queue.getJobCounts()).active > 0) await Bun.sleep(5)

    expect((await post(queue, 'obliterate', { confirm: 'busy' })).status).toBe(200)
    expect(Object.values(await queue.getJobCounts()).every(count => count === 0)).toBe(true)
    expect(await queue.getDeadLetterQueue().count()).toBe(0)
    expect(await queue.getCronScheduler().listSchedules()).toEqual([])
    expect(events).toContain('queue.obliterated')
  })

  it('cleans finished jobs past ids whose data is gone', async () => {
    const queue = createQueue('cleaning')
    for (let i = 0; i < 250; i++) await (await queue.add({ i })).moveToCompleted('ok')
    const [first] = await queue.getJobs('completed', 0, 0)
    await queue.redisClient.send('DEL', [queue.getJobKey(first.id)])

    expect(await (await post(queue, 'clean', { status: 'completed' })).json()).toEqual({ queue: 'cleaning', cleaned: 250 })
    expect((await queue.getJobCounts()).completed).toBe(0)
  })
})

describe('listing', () => {
  it('shows every job exactly once across the pages', async () => {
    const queue = createQueue('paging')
    for (let i = 0; i < 40; i++) await queue.add({ i }, { jobId: `w${i}` })
    for (let i = 0; i < 15; i++) await queue.add({ i }, { jobId: `d${i}`, delay: 60_000 })
    for (let i = 0; i < 10; i++) await (await queue.add({ i }, { jobId: `c${i}` })).moveToCompleted('ok')
    const other = createQueue('paging-other')
    for (let i = 0; i < 12; i++) await other.add({ i }, { jobId: `o${i}` })

    const seen: string[] = []
    for (let offset = 0; offset < 80; offset += 10) {
      const { jobs, total } = await fetchJobsWithTotal({ queues: [queue, other] }, undefined, undefined, { limit: 10, offset })
      expect(total).toBe(77)
      seen.push(...jobs.map(job => job.id))
    }
    expect(seen.length).toBe(77)
    expect(new Set(seen).size).toBe(77)
  })

  it('finds jobs by search beyond the first page', async () => {
    const queue = createQueue('searching')
    for (let i = 0; i < 230; i++) await queue.add({ i }, { jobId: `job-${i}` })
    const { jobs, total } = await fetchJobsWithTotal({ queues: [queue] }, undefined, undefined, { q: 'job-22', limit: 5, offset: 5 })
    // job-22 and job-220 to job-229
    expect(total).toBe(11)
    expect(jobs.map(job => job.id)).toEqual(['job-224', 'job-225', 'job-226', 'job-227', 'job-228'])
  })

  it('pages dead letters across queues', async () => {
    const store = new MemoryStore()
    const queues = ['first', 'second'].map(name => createQueue(name, { memory: { store } }))
    for (const queue of queues) {
      for (let i = 0; i < 3; i++) await queue.moveToDeadLetter((await queue.add({ i })).id, 'broken')
    }
    const page = await fetchDlqJobsWithTotal({ queues }, undefined, 2, 2)
    expect(page.total).toBe(6)
    expect(page.jobs.map(job => job.queue)).toEqual(['first', 'second'])
  })
})

it('reports the error rate as a percentage', async () => {
  const queue = createQueue('errors', { metrics: { enabled: true, collectInterval: 60_000 } })
  for (let i = 0; i < 4; i++) {
    const job = await queue.add({ i }, { attempts: 1 })
    if (i === 0) await job.moveToFailed(new Error('broken'))
    else await job.moveToCompleted('ok')
  }
  expect((await fetchQueueMetrics({ queues: [queue] }))[0].errorRate).toBe(25)
})
