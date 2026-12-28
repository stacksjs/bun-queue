import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { DatabaseRedisClient, MemoryRedisClient, MemoryStore, Queue } from '../src'

/** Numbers from 0 up to `below` that are the same in every run. */
function sequence(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state * 1103515245 + 12345) % 2147483648
    return Math.floor((state / 2147483648) * below)
  }
}

describe('SQLite driver', () => {
  it('answers like the memory driver', async () => {
    const next = sequence(7)
    const pick = <T>(items: T[]): T => items[next(items.length)]
    const word = (): string => pick(['a', 'b', 'c', 'd', 'é', 'Z', '10', '__proto__'])
    const index = (): string => String(next(9) - 4)
    const score = (): string => String(next(7) - 3)
    const bound = (): string => pick(['-inf', '+inf', score(), `(${score()}`])
    const commands: Record<string, Array<() => string[]>> = {
      list: [
        () => ['LPUSH', word(), word()],
        () => ['RPUSH', word(), word(), word()],
        () => ['RPUSH', word()],
        () => ['LPOP'],
        () => ['RPOP'],
        () => ['LRANGE', index(), index()],
        () => ['LREM', String(next(5) - 2), word()],
        () => ['LTRIM', String(next(3)), pick(['-1', '-2', '5'])],
        () => ['LPOS', word()],
        () => ['LLEN'],
      ],
      hash: [
        () => ['HSET', word(), word(), word(), word()],
        () => ['HDEL', word(), word()],
        () => ['HGET', word()],
        () => ['HMGET', word(), word()],
        () => ['HEXISTS', word()],
        () => ['HINCRBY', 'count', score()],
        () => ['HGETALL'],
      ],
      set: [
        () => ['SADD', word(), word()],
        () => ['SREM', word()],
        () => ['SISMEMBER', word()],
        () => ['SMEMBERS'],
        () => ['SCARD'],
      ],
      zset: [
        () => ['ZADD', score(), word(), score(), word()],
        () => ['ZADD', pick(['NX', 'XX', 'GT', 'LT']), 'CH', score(), word()],
        () => ['ZREM', word()],
        () => ['ZSCORE', word()],
        () => ['ZCARD'],
        () => ['ZRANGE', index(), index(), 'WITHSCORES'],
        () => ['ZCOUNT', bound(), bound()],
        () => ['ZRANGEBYSCORE', bound(), bound(), 'LIMIT', String(next(3)), String(next(4) - 1)],
        () => ['ZREMRANGEBYSCORE', bound(), score()],
      ],
      any: [
        () => ['DEL'],
        () => ['EXISTS'],
        () => ['SET', word()],
        () => ['GET'],
        () => ['INCR'],
        () => ['PTTL'],
      ],
    }

    const memory = new MemoryRedisClient(new MemoryStore())
    const database = new DatabaseRedisClient()
    const run = async (client: MemoryRedisClient | DatabaseRedisClient, [command, ...args]: string[], key: string): Promise<unknown> => {
      try {
        const result = await client.send(command, [key, ...args])
        if (command === 'SMEMBERS') return result.toSorted()
        return command === 'HGETALL' ? Object.entries(result).toSorted() : result
      }
      catch (err) {
        return String(err)
      }
    }
    for (let i = 0; i < 6000; i++) {
      const type = pick(Object.keys(commands))
      // Now and then a key that holds something else
      const key = type === 'any' || next(20) === 0 ? pick(Object.keys(commands)) : type
      const command = pick(commands[type])()
      const [expected, actual] = [await run(memory, command, key), await run(database, command, key)]
      expect({ i, key, command, result: actual }).toEqual({ i, key, command, result: expected })
    }
    database.close()
  })

  it('leaves nothing behind of a key that expired or was removed', async () => {
    const client = new DatabaseRedisClient()
    const rows = (): number => ['keys', 'lists', 'fields', 'scores']
      .map(name => client.getDatabase().query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM bun_queue_kv_${name}`).get()!.n)
      .reduce((sum, n) => sum + n)
    await client.send('RPUSH', ['list', 'a', 'b'])
    await client.send('HSET', ['hash', 'f', 'v'])
    await client.send('ZADD', ['zset', '1', 'm'])
    expect(rows()).toBe(7)
    await client.send('PEXPIRE', ['list', '5'])
    await client.send('DEL', ['hash'])
    await client.send('SET', ['zset', 'now a string'])
    await Bun.sleep(10)
    expect(await client.send('LLEN', ['list'])).toBe(0)
    expect(await client.send('RPUSH', ['list', 'c'])).toBe(1)
    expect(await client.send('PTTL', ['list'])).toBe(-1)
    expect(rows()).toBe(3)
    client.close()
  })

  it('takes over the data of older versions', async () => {
    const db = new Database(':memory:')
    db.run('CREATE TABLE bun_queue_kv (k TEXT PRIMARY KEY, t TEXT NOT NULL, v TEXT NOT NULL, expires_at INTEGER)')
    const put = (key: string, type: string, value: unknown, expiresAt: number | null = null): void => {
      db.run('INSERT INTO bun_queue_kv VALUES (?, ?, ?, ?)', [key, type, type === 'string' ? String(value) : JSON.stringify(value), expiresAt])
    }
    const jobs = ['one', 'two', 'three']
    put('queue:old:waiting', 'list', jobs)
    for (const id of jobs) put(`queue:old:job:${id}`, 'hash', { id, name: 'old', data: JSON.stringify({ id }), timestamp: '1', attemptsMade: '0', opts: '{}' })
    put('text', 'string', 'hello', Date.now() + 60_000)
    put('gone', 'string', 'x', Date.now() - 1)
    put('members', 'set', ['a', 'b'])
    put('scores', 'zset', { x: 2, y: 1.5 })

    const queue = new Queue<{ id: string }>('old', { driver: 'database', database: { db }, logLevel: 'silent' })
    expect((await queue.getJobs('waiting')).map(job => job.data.id).toSorted()).toEqual(jobs.toSorted())
    const seen: string[] = []
    const { promise, resolve } = Promise.withResolvers<void>()
    queue.process(1, async (job) => {
      if (seen.push(job.data.id) === 3) resolve()
    })
    await promise
    expect(seen).toEqual(jobs)
    await queue.close()

    const client = new DatabaseRedisClient({ db })
    expect(await client.get('text')).toBe('hello')
    expect(await client.send('PTTL', ['text'])).toBeWithin(1, 60_001)
    expect(await client.exists('gone')).toBe(false)
    expect((await client.send('SMEMBERS', ['members'])).toSorted()).toEqual(['a', 'b'])
    expect(await client.send('ZRANGE', ['scores', '0', '-1', 'WITHSCORES'])).toEqual(['y', '1.5', 'x', '2'])
    // An older version must not go on next to this one unnoticed
    expect(db.query('SELECT 1 FROM sqlite_master WHERE name = \'bun_queue_kv\'').get()).toBeNull()
    db.close()
  })

  it('stays fast with many jobs', async () => {
    const queue = new Queue('large', { driver: 'database', database: { path: ':memory:' }, logLevel: 'silent', metrics: { enabled: false } })
    const medianAdd = async (): Promise<number> => {
      const times: number[] = []
      for (let i = 0; i < 31; i++) {
        const start = performance.now()
        await queue.add({ i })
        times.push(performance.now() - start)
      }
      return times.toSorted((a, b) => a - b)[15]
    }
    await medianAdd()
    const empty = await medianAdd()
    for (let i = 0; i < 50; i++) await queue.redisClient.send('RPUSH', [queue.getKey('waiting'), ...Array.from({ length: 1000 }, () => crypto.randomUUID())])
    // It took 65 times as long when a list was one value
    expect(await medianAdd()).toBeLessThan(empty * 10 + 1)
    await queue.close()
  })
})
