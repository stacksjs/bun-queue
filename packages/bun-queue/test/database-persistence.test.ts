import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseFailedJobProvider, DatabaseRedisClient, Queue } from '../src'

const tempDirs: string[] = []
const openQueues: Queue<any>[] = []

function makeTempDbPath(name = 'persist.sqlite'): string {
  const dir = mkdtempSync(join(tmpdir(), 'bun-queue-db-test-'))
  tempDirs.push(dir)
  return join(dir, name)
}

afterEach(async () => {
  for (const q of openQueues.splice(0)) {
    await q.close().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('SQLite on-disk persistence & security', () => {
  it('persists queued jobs, job data, and TTL keys across close and reopen', async () => {
    const dbPath = makeTempDbPath()

    const q1 = new Queue<{ orderId: number }>('orders', {
      driver: 'database',
      database: { path: dbPath },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })

    const added = await q1.add({ orderId: 42 }, { jobId: 'order-42', attempts: 5 })
    await q1.redisClient.send('SET', ['test:ttl:key', 'alive', 'PX', '60000'])
    await q1.close()

    // Reopen from disk in a brand-new Queue instance
    const q2 = new Queue<{ orderId: number }>('orders', {
      driver: 'database',
      database: { path: dbPath },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    openQueues.push(q2)

    const reloaded = await q2.getJob(added.id)
    expect(reloaded).not.toBeNull()
    expect(reloaded!.data.orderId).toBe(42)
    expect(reloaded!.opts.attempts).toBe(5)

    const ttlVal = await q2.redisClient.send('GET', ['test:ttl:key'])
    expect(ttlVal).toBe('alive')

    const processed: number[] = []
    q2.process(1, async (job) => {
      processed.push(job.data.orderId)
      return 'done'
    })

    await Bun.sleep(80)
    expect(processed).toEqual([42])
  })

  it('handles prototype-pollution field names safely in DatabaseRedisClient hashes', async () => {
    const client = new DatabaseRedisClient({ path: ':memory:' })
    try {
      await client.send('HSET', ['proto:hash', 'constructor', 'safe-ctor', 'toString', 'safe-str', '__proto__', 'safe-proto'])
      const ctorVal = await client.send('HGET', ['proto:hash', 'constructor'])
      expect(ctorVal).toBe('safe-ctor')

      const missing = await client.send('HGET', ['proto:hash', 'valueOf'])
      expect(missing).toBeNull()

      const hasCtor = await client.send('HEXISTS', ['proto:hash', 'constructor'])
      expect(hasCtor).toBe(1)

      const hasMissing = await client.send('HEXISTS', ['proto:hash', 'hasOwnProperty'])
      expect(hasMissing).toBe(0)

      // Strict integer validation
      await expect(client.send('SET', ['bad:ttl', 'v', 'PX', '0'])).rejects.toThrow()
      await client.send('SET', ['str:num', '12abc'])
      await expect(client.send('INCR', ['str:num'])).rejects.toThrow()

      // Multi-key EXISTS
      await client.send('SET', ['mk:a', '1'])
      await client.send('SET', ['mk:b', '2'])
      expect(await client.send('EXISTS', ['mk:a', 'mk:b', 'mk:missing'])).toBe(2)
    }
    finally {
      client.close()
    }
  })

  it('persists DatabaseFailedJobProvider options, rejects SQL injection table names, and prunes by hours', async () => {
    const dbPath = makeTempDbPath('failed.sqlite')

    // SQL injection table name rejected
    expect(() => new DatabaseFailedJobProvider('failed_jobs; DROP TABLE users; --', { path: dbPath })).toThrow()

    const provider = new DatabaseFailedJobProvider('custom_failed_jobs', { path: dbPath })
    try {
      const id1 = await provider.log(
        'database',
        'emails',
        JSON.stringify({ name: 'WelcomeMail', data: { to: 'a@b.com' } }),
        new Error('bounce'),
        { attempts: 5, backoff: { type: 'exponential', delay: 2000 }, priority: 2 },
      )

      const found = await provider.find(id1)
      expect(found).not.toBeNull()
      expect(found!.queue).toBe('emails')
      expect(found!.options?.attempts).toBe(5)
      expect(found!.options?.priority).toBe(2)

      // Prune with 0 hours deletes everything
      const pruned = await provider.prune(0)
      expect(pruned).toBe(1)
      expect((await provider.all()).length).toBe(0)
    }
    finally {
      await provider.close()
    }
  })
})
