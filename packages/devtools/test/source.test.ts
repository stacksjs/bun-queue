import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { Queue } from '@stacksjs/bun-queue'
import { type DashboardServerHandle, serveDashboard } from '../src/serve-dashboard'
import { openRedisSource } from '../src/source'

const closing: Array<{ close: () => Promise<void> }> = []
afterEach(async () => {
  for (const item of closing.splice(0)) await item.close()
})

async function until(check: () => unknown, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Condition not met in time')
    await Bun.sleep(20)
  }
}

async function get(handle: DashboardServerHandle, path: string): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${handle.port}${path}`)
  expect(res.status).toBe(200)
  return res.json()
}

it('does not start without anything to show', async () => {
  await expect(serveDashboard({ port: 0 })).rejects.toThrow('nothing to show')
})

it('says so when Redis cannot be reached', async () => {
  await expect(serveDashboard({ port: 0, redis: { url: 'redis://:secret@127.0.0.1:1' } }))
    .rejects.toThrow(/^Cannot connect to Redis at 127\.0\.0\.1:1/)
})

it('runs demo queues that work', async () => {
  const handle = await serveDashboard({ port: 0, demo: true })
  closing.push(handle)
  expect((await get(handle, '/api/queues')).map((q: any) => q.name)).toEqual(['emails', 'images', 'webhooks', 'reports'])
  expect((await get(handle, '/api/groups')).length).toBe(1)
  expect((await get(handle, '/api/batches')).length).toBe(1)
  expect((await get(handle, '/api/schedules')).length).toBe(1)
  expect((await get(handle, '/api/dependencies')).links.length).toBeGreaterThan(0)
  await until(async () => (await get(handle, '/api/stats')).activeJobs > 0)
})

describe.if(Boolean(process.env.REDIS_URL))('queues in Redis', () => {
  const redis = { url: process.env.REDIS_URL }

  function openWorker(name: string, prefix: string, options = {}): Queue<any> {
    const queue = new Queue<any>(name, { driver: 'redis', redis, prefix, logLevel: 'silent', ...options })
    closing.push(queue)
    return queue
  }

  it('follows the queues of other processes, including new ones', async () => {
    const prefix = `t_${crypto.randomUUID().slice(0, 8)}`
    const emails = openWorker('emails', prefix, { clusterHashTags: true })
    await emails.scheduleCron({ cronExpression: '0 0 1 1 *', data: {} })
    const handle = await serveDashboard({ port: 0, redis: { ...redis, prefix } })
    closing.push(handle)
    expect((await get(handle, '/api/queues')).map((q: any) => [q.name, q.pendingJobs])).toEqual([['emails', 1]])

    const socket = new WebSocket(handle.wsUrl!)
    const messages: any[] = []
    socket.addEventListener('message', event => messages.push(JSON.parse(event.data)))
    socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'subscribe', channel: 'dashboard' })))
    await until(() => messages.some(m => m.type === 'subscribed'))
    const job = await emails.add({})
    await until(() => messages.some(m => m.event === 'job.added' && m.data.jobId === job.id && m.data.queue === 'emails'))
    socket.close()

    await openWorker('later', prefix).add({})
    await until(async () => (await get(handle, '/api/queues')).length === 2)
    await emails.obliterate()
    await until(async () => (await get(handle, '/api/queues')).length === 1, 12_000)
  }, 25_000)

  it('leaves the maintenance of the queues to their workers', async () => {
    const prefix = `t_${crypto.randomUUID().slice(0, 8)}`
    // Running for longer than the default stall threshold of the viewer, whose settings do not count
    const worker = openWorker('slow', prefix, { stalledJobCheckInterval: 0 })
    let runs = 0
    const finish = Promise.withResolvers<void>()
    worker.process(1, async () => {
      runs++
      await finish.promise
    })
    const job = await worker.add({})
    await until(() => runs === 1)
    await worker.redisClient.send('HSET', [worker.getKey('active-leases'), job.id, '1:elsewhere'])

    const source = await openRedisSource({ ...redis, prefix, queues: ['slow'] })
    closing.push(source)
    await Bun.sleep(300)
    expect((source.queues[0] as any).stalledChecker).toBeNull()
    expect((await source.queues[0].getJobCounts()).active).toBe(1)
    finish.resolve()
  })
})
