import { afterEach, describe, expect, it } from 'bun:test'
import { RedisClient } from 'bun'
import { MemoryStore } from '../src/drivers/memory-client'
import { Queue } from '../src/queue'

/**
 * A long job on a live worker runs once; a job whose worker died is recovered.
 *
 * Uses live Redis when REDIS_URL is provided (e.g., CI service container),
 * and the real in-memory driver locally when no Redis daemon is running.
 */

const liveRedisUrl = process.env.REDIS_URL
const queues: Queue[] = []
const clients: RedisClient[] = []

async function freshQueue(name: string, options: Record<string, unknown>): Promise<Queue> {
  if (liveRedisUrl) {
    const client = new RedisClient(liveRedisUrl)
    clients.push(client)
    const queue = new Queue(`${name}-${crypto.randomUUID()}`, {
      redis: { client },
      logLevel: 'silent',
      metrics: { enabled: false },
      ...options,
    } as any)
    queues.push(queue)
    return queue
  }

  const queue = new Queue(`${name}-${crypto.randomUUID()}`, {
    driver: 'memory',
    memory: { store: new MemoryStore() },
    logLevel: 'silent',
    metrics: { enabled: false },
    ...options,
  } as any)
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
      await Bun.sleep(1500)
      finished = true
      return 'done'
    })
    await queue.add({ n: 1 })
    for (let i = 0; i < 60 && !finished; i++) await Bun.sleep(50)
    await Bun.sleep(200)
    expect(finished).toBe(true)
    expect(runs).toBe(1)
  }, 15_000)

  it('honours a job\'s own lease over the queue threshold', async () => {
    const queue = await freshQueue('lease', { stalledJobCheckInterval: 80, stalledThreshold: 60_000 })
    const job = await queue.add({ n: 1 }, { lease: 300 })
    await queue.redisClient.send('LREM', [queue.getKey('waiting'), '0', job.id])
    await queue.redisClient.send('LPUSH', [queue.getKey('active'), job.id])
    await queue.redisClient.send('HSET', [queue.getJobKey(job.id), 'heartbeatAt', String(Date.now() - 1000)])
    let runs = 0
    queue.process(1, async () => {
      runs++
      return 'recovered'
    })
    for (let i = 0; i < 40 && runs === 0; i++) await Bun.sleep(50)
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

  it('recovers stalled jobs cleanly even when processedOn is empty string (no Lua tonumber crash)', async () => {
    const queue = await freshQueue('retry-stall', { stalledJobCheckInterval: 80, stalledThreshold: 200 })
    const job = await queue.add({ n: 2 })
    await queue.redisClient.send('LREM', [queue.getKey('waiting'), '0', job.id])
    await queue.redisClient.send('LPUSH', [queue.getKey('active'), job.id])
    await queue.redisClient.send('HSET', [queue.getJobKey(job.id), 'processedOn', ''])

    let runs = 0
    queue.process(1, async () => {
      runs++
      return 'ok'
    })
    for (let i = 0; i < 40 && runs === 0; i++) await Bun.sleep(50)
    expect(runs).toBe(1)
  }, 10_000)
})
