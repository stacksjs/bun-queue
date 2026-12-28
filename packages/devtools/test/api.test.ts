import type { DashboardConfig } from '../src/types'
import { batch, BatchProcessor, getQueueManager, JobBase, MemoryStore, Queue, QueueManager, setQueueManager } from '@stacksjs/bun-queue'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { dashboardRequestHandlers, relayQueueEvents } from '../src/serve-dashboard'

const queues: Queue<any>[] = []
afterEach(async () => {
  for (const queue of queues.splice(0)) await queue.close()
})

function open(name: string, options: Record<string, unknown> = {}): Queue<any> {
  const queue = new Queue(name, { driver: 'memory', prefix: `api-${crypto.randomUUID()}`, logLevel: 'silent', ...options })
  queues.push(queue)
  return queue
}

type Call = (path: string, method?: string, body?: unknown) => Promise<{ status: number, body: any }>

function client(...served: Queue<any>[]): Call {
  return clientFor({ queues: served })
}

function clientFor(config: DashboardConfig): Call {
  const { routes, onRequest } = dashboardRequestHandlers(config)
  return async (path, method = 'GET', body) => {
    const request = new Request(`http://localhost${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const response = (await (routes[new URL(request.url).pathname] ?? onRequest)(request))!
    return { status: response.status, body: await response.json().catch(() => null) }
  }
}

describe('job data', () => {
  it('shows and saves values that are not objects as they are', async () => {
    const queue = open('raw')
    const call = client(queue)
    for (const data of ['text', 7, null, [1, 2], false]) {
      const created = await call('/api/queues/raw/jobs', 'POST', { data })
      expect(created.body.data).toEqual(data)
      const saved = await call(`/api/jobs/${created.body.id}/data`, 'PATCH', { data: created.body.data })
      expect(saved.body.data).toEqual(data)
      expect((await queue.getJob(created.body.id))!.data).toEqual(data)
    }
    expect((await call('/api/queues/raw/jobs', 'POST', {})).body.data).toEqual({})
  })
})

describe('failing reads', () => {
  it('are reported as errors, not as missing data', async () => {
    const queue = open('down')
    const job = await queue.add({ n: 1 })
    const call = client(queue)
    const log = spyOn(console, 'error').mockImplementation(() => {})
    const send = spyOn(queue.redisClient, 'send').mockRejectedValue(new Error('connection lost'))
    const hgetall = spyOn(queue.redisClient, 'hgetall').mockRejectedValue(new Error('connection lost'))
    try {
      for (const path of ['groups', 'batches', 'schedules', 'dependencies', 'queues', 'dlq', `jobs/${job.id}`, `jobs/${job.id}/logs`, 'groups/a', 'batches/a', 'groups/a/jobs', 'batches/a/jobs']) {
        log.mockClear()
        expect([path, (await call(`/api/${path}`)).status]).toEqual([path, 500])
        expect(String(log.mock.calls[0].at(-1))).toContain('connection lost')
      }
    }
    finally {
      send.mockRestore()
      hgetall.mockRestore()
      log.mockRestore()
    }
  })

  it('do not hide a job that another queue has', async () => {
    const [down, up] = [open('down'), open('up')]
    const job = await up.add({})
    await down.ensureReady()
    const getJob = spyOn(down, 'getJob').mockRejectedValue(new Error('connection lost'))
    expect((await client(down, up)(`/api/jobs/${job.id}`)).body.queue).toBe('up')
    getJob.mockRestore()
  })
})

describe('groups', () => {
  it('are found on every connection', async () => {
    const [mail, sms, other] = [open('mail', { prefix: 'app-a' }), open('sms', { prefix: 'app-a' }), open('push', { prefix: 'app-b' })]
    for (const [queue, group] of [[mail, 'notify'], [sms, 'notify'], [other, 'notify'], [other, 'mobile']] as const) {
      await queue.redisClient.send('SADD', [`${queue.prefix}:groups`, group])
      await queue.redisClient.send('SADD', [`${queue.prefix}:group:${group}`, queue.name])
      await queue.add({ group })
    }
    const call = client(mail, sms, other)
    expect((await call('/api/groups')).body.map((group: any) => [group.id, group.jobCount])).toEqual([['mobile', 2], ['notify', 4]])
    expect((await call('/api/groups/notify/jobs')).body.map((job: any) => job.queue).sort()).toEqual(['mail', 'push', 'push', 'sms'])
    expect((await call('/api/groups/nope')).status).toBe(404)
  })
})

class Import extends JobBase {
  override tries = 1

  async handle(): Promise<void> {}
}

describe('batches', () => {
  it('of both kinds are listed with their jobs', async () => {
    const previous = getQueueManager()
    const manager = new QueueManager({
      default: 'main',
      connections: { main: { driver: 'memory', memory: { store: new MemoryStore() }, prefix: 'batches', logLevel: 'silent' } },
    })
    setQueueManager(manager)
    try {
      const [files, mail] = [manager.queue('files'), manager.queue('mail')]
      const call = client(files, mail, manager.queue('default'))
      const bus = await batch([new Import().onQueue('files'), new Import().onQueue('mail'), new Import().onQueue('mail')])
        .name('nightly')
        .allowFailures()
        .onConnection('main')
        .dispatch()
      expect(bus.totalJobs).toBe(3)
      const [first, second] = await bus.getJobs()
      await first.moveToCompleted(null)
      await second.moveToFailed(new Error('no'))
      const processor = await new BatchProcessor(files).createBatch([{ n: 1 }, { n: 2 }])

      const listed = (await call('/api/batches')).body
      expect(listed.length).toBe(2)
      const found = (await call(`/api/batches/${bus.id}`)).body
      expect(found).toMatchObject({ name: bus.name, totalJobs: 3, processedJobs: 2, failedJobs: 1, pendingJobs: 1, progress: 67, status: 'active' })
      expect(listed).toContainEqual(found)
      const jobs = (await call(`/api/batches/${bus.id}/jobs`)).body
      expect(jobs.map((job: any) => [job.queue, job.status])).toEqual([['files', 'completed'], ['mail', 'failed'], ['mail', 'waiting']])
      expect((await call(`/api/batches/${bus.id}/jobs?limit=1&offset=1`)).body.map((job: any) => job.id)).toEqual([second.id])

      const processorId = processor.id
      expect(listed.map((entry: any) => entry.id).sort()).toEqual([bus.id, processorId].sort())
      expect((await call(`/api/batches/${processorId}`)).body).toMatchObject({ totalJobs: 2, pendingJobs: 2, failedJobs: 0 })
      expect((await call(`/api/batches/${processorId}/jobs`)).body.length).toBe(2)
      expect((await call('/api/batches/nope')).status).toBe(404)
      expect((await call('/api/batches/nope/jobs')).body).toEqual([])
    }
    finally {
      setQueueManager(previous)
      await manager.close()
    }
  })
})

describe('schedules', () => {
  it('can be paused, resumed, run now and deleted', async () => {
    const queue = open('cron')
    const id = await queue.scheduleCron({ cronExpression: '0 6 * * *', data: { report: 'daily' } })
    const call = client(queue)
    const path = `/api/schedules/cron/${encodeURIComponent(id)}`
    const paused = async (): Promise<boolean> => (await call('/api/schedules')).body[0].paused

    expect(await paused()).toBe(false)
    expect((await call(`${path}/pause`, 'POST')).status).toBe(200)
    expect(await paused()).toBe(true)
    expect((await call(`${path}/resume`, 'POST')).status).toBe(200)
    expect(await paused()).toBe(false)

    const before = (await queue.getJobCounts()).waiting
    expect((await call(`${path}/trigger`, 'POST')).status).toBe(201)
    expect((await queue.getJobCounts()).waiting).toBe(before + 1)

    expect((await call(path, 'DELETE')).status).toBe(200)
    expect((await call('/api/schedules')).body).toEqual([])
    for (const action of ['pause', 'resume', 'trigger']) expect((await call(`${path}/${action}`, 'POST')).status).toBe(404)
    expect((await call(path, 'DELETE')).status).toBe(404)
  })
})

describe('queues of the same name', () => {
  it('can be told apart', async () => {
    const [first, second] = [open('mail', { prefix: 'same-a' }), open('mail', { prefix: 'same-b' })]
    const job = await second.add({ from: 'second' })
    const call = client(first, second)
    expect((await call('/api/queues')).body.map((queue: any) => [queue.id, queue.jobCount])).toEqual([['mail', 0], ['same-b:mail', 1]])
    expect((await call('/api/jobs')).body[0].queue).toBe('same-b:mail')
    expect((await call(`/api/jobs/${job.id}?queue=same-b%3Amail`)).body.data).toEqual({ from: 'second' })
    await call('/api/queues/same-b%3Amail/pause', 'POST')
    expect([await first.isPaused(), await second.isPaused()]).toEqual([false, true])
  })
})

describe('dependency graph', () => {
  it('shows jobs with dependencies and nothing else', async () => {
    const queue = open('flow')
    for (let i = 0; i < 60; i++) await queue.add({ unrelated: i })
    const root = await queue.add({}, { jobId: 'root' })
    await queue.add({}, { jobId: 'middle', dependsOn: root.id })
    await queue.add({}, { jobId: 'leaf', dependsOn: ['middle', 'root'] })
    const { nodes, links } = (await client(queue)('/api/dependencies')).body
    expect(nodes.map((node: any) => node.id).sort()).toEqual(['leaf', 'middle', 'root'])
    expect(nodes.every((node: any) => node.queue === 'flow')).toBe(true)
    expect(links.map((link: any) => `${link.source}>${link.target}`).sort()).toEqual(['middle>leaf', 'root>leaf', 'root>middle'])
    expect((await client(open('empty'))('/api/dependencies')).body).toEqual({ nodes: [], links: [] })
  })
})

it('relays progress, and why a job was moved to the dead letter queue', async () => {
  const queue = open('relay')
  const sent: Array<[string, string, any]> = []
  const detach = relayQueueEvents({ broadcast: (channel, event, data) => { sent.push([channel, event, data]) } }, [queue])
  queue.events.emitJobProgress('1', 40)
  queue.events.emitJobMovedToDeadLetter('1', 'relay-dead-letter', 'out of attempts')
  detach()
  queue.events.emitJobProgress('1', 50)
  expect(sent.map(([channel, event, data]) => [channel, event, data.progress ?? data.reason])).toEqual([
    ['queue.relay', 'job.progress', 40],
    ['dashboard', 'job.progress', 40],
    ['queue.relay', 'job.dead_letter', 'out of attempts'],
    ['dashboard', 'job.dead_letter', 'out of attempts'],
  ])
})

describe('all jobs at once', () => {
  async function fail(queue: Queue<any>, count: number, options = {}): Promise<void> {
    for (let n = 0; n < count; n++) await queue.add({ n }, { attempts: 1, ...options })
    let failed = 0
    await new Promise<void>((resolve) => {
      queue.events.on('jobFailed', () => { if (++failed === count) resolve() })
      queue.process(1, async () => { throw new Error('nope') })
    })
    await queue.pause({ waitForActive: true })
  }

  it('retries the failed jobs of one queue or all queues', async () => {
    const [a, b] = [open('a'), open('b')]
    await fail(a, 60)
    await fail(b, 2)
    const call = client(a, b)
    expect((await call('/api/jobs/retry-all', 'POST', { queue: 'missing' })).status).toBe(404)
    expect((await call('/api/jobs/retry-all', 'POST', { queue: 5 })).status).toBe(400)
    expect((await call('/api/jobs/retry-all')).status).toBe(405)
    expect((await b.getJobCounts()).failed).toBe(2)

    expect((await call('/api/jobs/retry-all', 'POST', { queue: 'a' })).body).toEqual({ retried: 60 })
    expect((await a.getJobCounts()).failed).toBe(0)
    expect((await call('/api/jobs/retry-all', 'POST', {})).body).toEqual({ retried: 2 })
    expect((await call('/api/jobs/retry-all', 'POST', {})).body).toEqual({ retried: 0 })
  })

  it('republishes the dead letters of one queue or all queues', async () => {
    const [a, b] = [open('a'), open('b')]
    await fail(a, 3, { deadLetter: true })
    await fail(b, 1, { deadLetter: true })
    const call = client(a, b)
    // The last ones get there after they are reported as failed
    while ((await call('/api/dlq')).body.length < 4) await Bun.sleep(5)
    expect((await call('/api/dlq/republish-all', 'POST', { queue: 'a' })).body).toEqual({ republished: 3, failed: 0 })
    expect((await call('/api/dlq')).body).toHaveLength(1)
    expect((await call('/api/dlq/republish-all', 'POST', {})).body).toEqual({ republished: 1, failed: 0 })
  })
})

describe('a read-only dashboard', () => {
  it('shows everything and refuses every change', async () => {
    const queue = open('q')
    const job = await queue.add({ n: 1 })
    const call = clientFor({ queues: [queue], readOnly: true })
    expect((await call('/api/config')).body.readOnly).toBe(true)
    expect((await client(queue)('/api/config')).body.readOnly).toBe(false)
    expect((await call(`/api/jobs/${job.id}`)).body.data).toEqual({ n: 1 })

    const changes: Array<[string, string]> = [
      ['POST', `jobs/${job.id}/retry`], ['PATCH', `jobs/${job.id}/data`], ['DELETE', `jobs/${job.id}`],
      ['POST', 'jobs/bulk-retry'], ['POST', 'jobs/bulk-delete'], ['POST', 'jobs/retry-all'],
      ['POST', 'dlq/republish-all'], ['DELETE', 'queues/q/dlq'], ['DELETE', `queues/q/dlq/${job.id}`], ['POST', `queues/q/dlq/${job.id}/republish`],
      ...['pause', 'resume', 'empty', 'obliterate', 'clean', 'jobs'].map(action => ['POST', `queues/q/${action}`] as [string, string]),
      ['POST', 'schedules/q/s/trigger'], ['DELETE', 'schedules/q/s'],
    ]
    for (const [method, path] of changes) {
      expect([path, (await call(`/api/${path}`, method, { confirm: 'q', data: {} })).status]).toEqual([path, 403])
    }
    expect(await queue.getJobCounts()).toMatchObject({ waiting: 1 })
    expect(await queue.isPaused()).toBe(false)
  })
})
