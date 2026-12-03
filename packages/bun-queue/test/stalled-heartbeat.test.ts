import { afterEach, describe, expect, it } from 'bun:test'
import { RedisClient } from 'bun'
import { Queue } from '../src/queue'

/**
 * A long job on a live worker runs once; a job whose worker died is recovered.
 *
 * The stalled-job checker used to call any active job stalled once it was 10
 * seconds past its start, and nothing renewed that, so with the defaults every
 * job longer than about 10 seconds was handed to a second worker while the
 * first was still running it. Now the worker heartbeats each job it runs and
 * the checker measures from the last heartbeat against the job's lease.
 */

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const queues: Queue[] = []
const clients: RedisClient[] = []

async function freshQueue(name: string, options: Record<string, unknown>): Promise<Queue> {
  const client = new RedisClient(url)
  clients.push(client)
  const queue = new Queue(`${name}-${crypto.randomUUID()}`, { redis: { client }, logLevel: 'silent', ...options } as any)
  queues.push(queue)
  return queue
}

afterEach(async () => {
  for (const queue of queues.splice(0))
    await queue.close().catch(() => {})
  for (const client of clients.splice(0))
    client.close()
})

describe('stalled jobs and heartbeats', () => {
  it('runs a job longer than its stall threshold exactly once on a live worker', async () => {
    const queue = await freshQueue('long', { stalledJobCheckInterval: 100, stalledThreshold: 600 })
    let runs = 0
    let finished = false
    queue.process(2, async () => {
      runs++
      await Bun.sleep(2500)
      finished = true
      return 'done'
    })
    await queue.add({ n: 1 })
    for (let i = 0; i < 60 && !finished; i++) await Bun.sleep(100)
    await Bun.sleep(300)
    expect(finished).toBe(true)
    expect(runs).toBe(1)
  }, 15_000)

  it('honours a job\'s own lease over the queue threshold', async () => {
    const queue = await freshQueue('lease', { stalledJobCheckInterval: 100, stalledThreshold: 60_000 })
    const job = await queue.add({ n: 1 }, { lease: 400 })
    // Active with a heartbeat that is already older than the job's lease, as a
    // job whose worker died looks.
    await queue.redisClient.send('LREM', [queue.getKey('waiting'), '0', job.id])
    await queue.redisClient.send('LPUSH', [queue.getKey('active'), job.id])
    await queue.redisClient.send('HSET', [queue.getJobKey(job.id), 'heartbeatAt', String(Date.now() - 1000)])
    let runs = 0
    queue.process(1, async () => {
      runs++
      return 'recovered'
    })
    for (let i = 0; i < 40 && runs === 0; i++) await Bun.sleep(100)
    expect(runs).toBe(1)
  }, 10_000)

  it('heartbeat() reports a job that is no longer active', async () => {
    const queue = await freshQueue('beat', { stalledJobCheckInterval: 0 })
    const job = await queue.add({ n: 1 })
    expect(await job.heartbeat()).toBe(false)
    await queue.redisClient.send('LREM', [queue.getKey('waiting'), '0', job.id])
    await queue.redisClient.send('LPUSH', [queue.getKey('active'), job.id])
    expect(await job.heartbeat()).toBe(true)
    await job.refresh()
    expect(job.heartbeatAt).toBeGreaterThan(Date.now() - 5000)
  })
})
