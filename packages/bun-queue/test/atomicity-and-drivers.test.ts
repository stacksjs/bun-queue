import { afterEach, describe, expect, it } from 'bun:test'
import { scriptLoader } from '../src/commands'
import { DatabaseRedisClient, MemoryRedisClient, MemoryStore } from '../src/drivers'
import { Queue } from '../src/queue'

const openQueues: Queue<any>[] = []
const openClients: Array<{ close: () => void }> = []

afterEach(async () => {
  for (const q of openQueues.splice(0)) {
    await q.close().catch(() => {})
  }
  for (const c of openClients.splice(0)) {
    try { c.close() }
    catch {}
  }
})

describe('Core Queue Atomicity & Storage Driver Correctness', () => {
  it('propagates transport errors from getJob(), getJobs(), and getJobCounts() instead of swallowing them', async () => {
    const store = new MemoryStore()
    const client = new MemoryRedisClient(store)
    const q = new Queue('err-prop', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    openQueues.push(q)
    await q.add({ ok: 1 })

    // Simulate transient Redis disconnect on send()
    const origSend = q.redisClient.send.bind(q.redisClient)
    q.redisClient.send = async () => {
      throw new Error('ECONNRESET: connection lost')
    }

    await expect(q.getJob('1')).rejects.toThrow(/ECONNRESET/)
    await expect(q.getJobs('waiting')).rejects.toThrow(/ECONNRESET/)
    await expect(q.getJobCounts()).rejects.toThrow(/ECONNRESET/)

    // Restore so close() succeeds cleanly
    q.redisClient.send = origSend
    void client
  })

  it('startJob Lua cleans deleted jobs without resurrection and fences mismatched leases', async () => {
    const store = new MemoryStore()
    const client = new MemoryRedisClient(store) as any
    openClients.push(client)

    const jobKey = 'q:job:42'
    const activeKey = 'q:active'
    const leasesKey = 'q:active-leases'

    // 1. Deleted job hash: startJob returns null, cleans active & leases, and does NOT create hash
    await client.send('RPUSH', [activeKey, '42'])
    await client.send('HSET', [leasesKey, '42', '1000:tok-1'])
    const missing = await scriptLoader.execCommand(client, 'startJob', [jobKey, activeKey, leasesKey], ['42', 'tok-1', '1005'])
    expect(missing).toBeNull()
    expect(await client.exists(jobKey)).toBe(false)
    expect(await client.send('LLEN', [activeKey])).toBe(0)
    expect(await client.send('HGET', [leasesKey, '42'])).toBeNull()

    // 2. Lease mismatch: returns 'LEASE_LOST' and does NOT clobber newer worker's metadata
    await client.send('HSET', [jobKey, 'id', '42', 'data', '{}', 'processedOn', '2000', 'leaseToken', 'tok-new'])
    await client.send('RPUSH', [activeKey, '42'])
    await client.send('HSET', [leasesKey, '42', '2000:tok-new'])
    const lost = await scriptLoader.execCommand(client, 'startJob', [jobKey, activeKey, leasesKey], ['42', 'tok-old', '1005'])
    expect(lost).toBe('LEASE_LOST')
    expect(await client.send('HGET', [jobKey, 'leaseToken'])).toBe('tok-new')
    expect(await client.send('HGET', [jobKey, 'processedOn'])).toBe('2000')

    // 3. Matching lease: updates metadata and returns full hash in 1 RTT
    const hash = await scriptLoader.execCommand(client, 'startJob', [jobKey, activeKey, leasesKey], ['42', 'tok-new', '2050'])
    expect(hash.leaseToken).toBe('tok-new')
    expect(hash.processedOn).toBe('2050')
    expect(hash.heartbeatAt).toBe('2050')
  })

  it('drain() atomically drains pending jobs without deleting active job hashes', async () => {
    const store = new MemoryStore()
    const q = new Queue<{ n: number }>('drain-safe', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    openQueues.push(q)

    const jActive = await q.add({ n: 1 })
    const jWaiting = await q.add({ n: 2 })
    const jPrio = await q.add({ n: 3 }, { priority: 5 })
    const jDelayed = await q.add({ n: 4 }, { delay: 60_000 })

    // Simulate jActive being claimed by a worker
    await scriptLoader.execCommand(
      q.redisClient,
      'promoteAndClaim',
      [q.getKey('delayed'), q.getKey('waiting'), q.getKey('active'), q.getKey('meta:paused'), q.getKey('active-leases'), q.getKey('prioritized')],
      ['1', String(Date.now()), 'lease-1', '100'],
    )
    // Wait: prioritized job jPrio is claimed first! Let's check which one is active
    const activeIds = await q.redisClient.send('LRANGE', [q.getKey('active'), '0', '-1']) as string[]
    expect(activeIds.length).toBe(1)
    const activeId = activeIds[0]

    await q.drain(true)

    // Active job MUST still exist intact in Redis
    const activeJob = await q.getJob(activeId)
    expect(activeJob).not.toBeNull()
    expect(activeJob!.id).toBe(activeId)

    // Pending jobs MUST be removed
    const counts = await q.getJobCounts()
    expect(counts.waiting).toBe(0)
    expect(counts.delayed).toBe(0)
    expect(counts.active).toBe(1)
    expect(await q.getJob(jDelayed.id)).toBeNull()
    void jActive
    void jWaiting
    void jPrio
  })

  for (const [label, createClient] of [
    ['MemoryRedisClient', () => new MemoryRedisClient(new MemoryStore())],
    ['DatabaseRedisClient', () => new DatabaseRedisClient({ path: ':memory:' })],
  ] as const) {
    describe(`${label} SCAN, ZSET bounds, ZADD flags & overflow safety`, () => {
      it('SCAN visits every live key even with expired keys, brackets in names, and COUNT NaN', async () => {
        const client = createClient()
        openClients.push(client)

        await client.send('SET', ['q[alpha]:1', 'v1'])
        await client.send('SET', ['q[alpha]:2', 'v2', 'PX', '1'])
        await client.send('SET', ['q[alpha]:3', 'v3'])
        await client.send('SET', ['q[alpha]:4', 'v4'])
        await client.send('SET', ['other:1', 'o1'])
        await new Promise(r => setTimeout(r, 10))

        // COUNT NaN must not hang
        const [c0, page0] = await client.send('SCAN', ['0', 'MATCH', 'q[alpha]:*', 'COUNT', 'NaN'])
        expect(c0).toBe('0')
        expect(page0.sort()).toEqual(['q[alpha]:1', 'q[alpha]:3', 'q[alpha]:4'])

        // Small page size (COUNT 1) must visit all live keys with zero skips
        let cursor = '0'
        const found: string[] = []
        let guard = 0
        do {
          const [next, batch] = await client.send('SCAN', [cursor, 'MATCH', 'q[alpha]:*', 'COUNT', '1'])
          cursor = String(next)
          found.push(...batch)
          guard += 1
          expect(guard).toBeLessThan(20)
        } while (cursor !== '0')
        expect(found.sort()).toEqual(['q[alpha]:1', 'q[alpha]:3', 'q[alpha]:4'])
      })

      it('supports ZADD NX/XX/GT/LT/CH, ZCOUNT, exclusive ZRANGEBYSCORE bounds, LIMIT offset -1, HMGET, MGET, and INCR overflow', async () => {
        const client = createClient()
        openClients.push(client)

        // ZADD flags
        expect(await client.send('ZADD', ['zs', 'XX', '10', 'missing'])).toBe(0)
        expect(await client.send('ZADD', ['zs', '10', 'a', '20', 'b', '30', 'c'])).toBe(3)
        expect(await client.send('ZADD', ['zs', 'NX', '99', 'a'])).toBe(0)
        expect(await client.send('ZSCORE', ['zs', 'a'])).toBe('10')
        expect(await client.send('ZADD', ['zs', 'GT', 'CH', '5', 'a'])).toBe(0)
        expect(await client.send('ZADD', ['zs', 'GT', 'CH', '15', 'a'])).toBe(1)
        expect(await client.send('ZSCORE', ['zs', 'a'])).toBe('15')
        expect(await client.send('ZADD', ['zs', 'LT', 'CH', '12', 'a'])).toBe(1)
        expect(await client.send('ZSCORE', ['zs', 'a'])).toBe('12')

        // Exclusive score bounds & LIMIT offset -1 & ZCOUNT
        expect(await client.send('ZRANGEBYSCORE', ['zs', '(12', '(30'])).toEqual(['b'])
        expect(await client.send('ZRANGEBYSCORE', ['zs', '-inf', '+inf', 'LIMIT', '1', '-1'])).toEqual(['b', 'c'])
        expect(await client.send('ZCOUNT', ['zs', '(12', '30'])).toBe(2)

        // HMGET & MGET
        await client.send('HSET', ['h1', 'f1', 'v1', 'f2', 'v2'])
        expect(await client.send('HMGET', ['h1', 'f1', 'missing', 'f2'])).toEqual(['v1', null, 'v2'])
        await client.send('SET', ['s1', 'a'])
        expect(await client.send('MGET', ['s1', 'nope'])).toEqual(['a', null])

        // INCR overflow check
        await client.send('SET', ['maxint', String(Number.MAX_SAFE_INTEGER)])
        await expect(client.send('INCR', ['maxint'])).rejects.toThrow(/overflow/i)
      })
    })
  }

  it('MemoryStore rotates expiringKeys so keys after index 16 are still actively reaped', async () => {
    const store = new MemoryStore()
    // Insert 20 long-TTL keys first, then 5 short-TTL keys
    for (let i = 0; i < 20; i++) {
      store.ops.set(`long:${i}`, '1', { px: 60_000 })
    }
    for (let i = 0; i < 5; i++) {
      store.ops.set(`short:${i}`, '1', { px: 1 })
    }
    await new Promise(r => setTimeout(r, 15))
    // Trigger 3 reaper cycles (each 256 writes checks 16 keys and rotates them)
    for (let i = 0; i < 768; i++) {
      store.ops.set('touch', String(i))
    }
    // All 5 short keys should have been reaped from the backing entries map
    for (let i = 0; i < 5; i++) {
      expect(store.ops.exists(`short:${i}`)).toBe(0)
    }
  })
})
