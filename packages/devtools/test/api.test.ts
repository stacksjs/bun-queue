import { Queue } from '@stacksjs/bun-queue'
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
  const { routes, onRequest } = dashboardRequestHandlers({ queues: served })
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
